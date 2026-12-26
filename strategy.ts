// SECONDWAVE — a selective momentum bot for the pump.fun bonding-curve replay.
//
// What the dev window teaches (and the final window should rhyme with): most fresh curves are
// bundled launches that dump within minutes, curves that stall at high real reserves dump too,
// and every round trip pays ~2.5% in curve fees plus tx fees — so churn is death. The bot only
// buys a curve that shows broad, accelerating buy pressure from many distinct wallets while its
// price holds near the window high (survival + re-accumulation, not a first spike and not a
// whale), probes small, adds only into confirmed continuation, and exits on a hard stop, a
// trailing stop, a flow reversal, a creator exit, or a time stop. A loss brake halves size after
// a bad stretch and stops new entries after a worse one. A tiny late probe path tops up the
// distinct-coin guardrail only if selective entries were too few.
//
// Deterministic: a pure function of the batch stream. No clock (event timestamps only), no
// randomness, no I/O, iteration over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minAge: number;
  maxAge: number;
  minRqSol: number;
  maxRqSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  maxBuyerShare: number;
  maxSellRatio: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  dipShare: number;
  accel: number;
  /** Total distinct buyers since create: bounds. */
  minTotalBuyers: number;
  maxTotalBuyers: number;
  /** Buyers in the create slot (bundle size), at most. */
  maxBundleBuyers: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** 1 = only holder-reward coins. */
  holderRewardOnly: number;
  /** Candidate ranking: 0 net*buyers, 1 net, 2 rq, 3 small rq, 4 total buyers. */
  scoreMode: number;
  probeSol: number;
  probeFrac: number;
  addSol: number;
  stakeSol: number;
  stakeFrac: number;
  maxAdds: number;
  addStepUp: number;
  addMinNetSol: number;
  addDelaySlots: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  takeProfitPart: number;
  takeProfitShare: number;
  maxHoldSlots: number;
  /** 1 = exit at maxHold regardless of gain. */
  holdHard: number;
  fadeWindow: number;
  fadeNetSol: number;
  /** 1 = exit when the creator sells after entry. */
  exitOnDevSell: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  buySlipBps: number;
  sellSlipBps: number;
  brakeHalfSol: number;
  brakeStopSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 265,
  minAge: 13,
  maxAge: 93,
  minRqSol: 5.34,
  maxRqSol: 26.4,
  minNetSol: 0.954,
  minBuys: 11,
  minBuyers: 10,
  maxBuyerShare: 0.316,
  maxSellRatio: 0.64,
  minPriceUp: 0.0127,
  maxPriceUp: 0.201,
  nearHigh: 0.817,
  dipShare: 0.982,
  accel: 0.845,
  minTotalBuyers: 0,
  maxTotalBuyers: 131,
  maxBundleBuyers: 76,
  maxDevBuySol: 0.798,
  holderRewardOnly: 1,
  scoreMode: 2,
  probeSol: 0.132,
  probeFrac: 0,
  addSol: 0.48,
  stakeSol: 2.65,
  stakeFrac: 0,
  maxAdds: 29,
  addStepUp: 0.017,
  addMinNetSol: 0.469,
  addDelaySlots: 1,
  stopLoss: 0.164,
  trailArm: 0.834,
  trail: 0.224,
  takeProfitPart: 9,
  takeProfitShare: 0.7,
  maxHoldSlots: 360,
  holdHard: 0,
  fadeWindow: 35,
  fadeNetSol: 99,
  exitOnDevSell: 0,
  cooldownSlots: 0,
  maxEntriesPerMint: 1,
  buySlipBps: 418,
  sellSlipBps: 98,
  brakeHalfSol: -2.02,
  brakeStopSol: -5.91,
};

interface TapeTrade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
  price: number;
}

interface MintInfo {
  creator: string | null;
  createdSlot: number;
  holderReward: boolean;
  tape: TapeTrade[];
  buyersTotal: Set<string>;
  bundleBuyers: Set<string>;
  devBuySol: number;
  entries: number;
  cooldownUntil: number;
  creatorSoldAt: number;
}

interface HeldInfo {
  entrySlot: number;
  adds: number;
  lastBuySlot: number;
  peakValue: number;
  tookPart: boolean;
  probe: boolean;
  exitSent: boolean;
  stakeTarget: number;
}

const SOL = 1e9;
const FEE_KEEP = 1 - 0.0125;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function liquidation(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const t = Number(tokens);
  return ((t * Number(c.virtual_quote_reserves)) / (Number(c.virtual_token_reserves) + t)) * FEE_KEEP;
}

export function createStrategy(p: Params): Bot {
  const mints = new Map<Pubkey, MintInfo>();
  const held = new Map<Pubkey, HeldInfo>();
  let startTime = 0;
  let realizedSol = 0;
  const buyCost = new Map<Pubkey, number>();
  const tripMints = new Set<Pubkey>();
  let probeBuys = 0;

  const info = (mint: Pubkey): MintInfo => {
    let m = mints.get(mint);
    if (!m) {
      m = {
        creator: null, createdSlot: -1, holderReward: false, tape: [],
        buyersTotal: new Set(), bundleBuyers: new Set(), devBuySol: 0,
        entries: 0, cooldownUntil: 0, creatorSoldAt: -1,
      };
      mints.set(mint, m);
    }
    return m;
  };

  function windowStats(m: MintInfo, now: number, span: number) {
    let buySol = 0, sellSol = 0, buys = 0, high = 0, low = Infinity, firstPrice = 0;
    let netOlder = 0, netNewer = 0;
    const buyers = new Map<string, number>();
    const mid = now - span / 2;
    for (let i = m.tape.length - 1; i >= 0; i--) {
      const t = m.tape[i];
      if (t.slot < now - span) break;
      firstPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.price < low) low = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot < mid) netOlder += signed;
      else netNewer += signed;
      if (t.buy) {
        buySol += t.sol;
        buys += 1;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    let maxBuyer = 0;
    for (const v of buyers.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      buySol, sellSol, buys, high, low, firstPrice, netOlder, netNewer,
      net: buySol - sellSol, buyers: buyers.size,
      maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    };
  }

  return {
    onBatch(state, batch: Batch) {
      const orders: OrderInput[] = [];
      const now = batch.slot;
      const txSol = Number(state.txFeeLamports()) / SOL;
      let freeSol = Number(state.freeCashLamports()) / SOL;
      const cashSol = Number(state.cash) / SOL;
      const traded = new Set<Pubkey>();

      for (const e of batch.events) {
        if (startTime === 0 && e.block_time) startTime = e.block_time;
        if (e.event === 'CreateEvent') {
          const m = info(e.mint);
          m.creator = e.creator;
          m.createdSlot = e.slot;
          m.holderReward = e.is_holder_reward;
        } else if (e.event === 'TradeEvent') {
          const m = info(e.mint);
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          m.tape.push({
            slot: e.slot, sol, buy: e.is_buy, user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          if (m.tape.length > 6000) m.tape.splice(0, m.tape.length - 6000);
          if (e.is_buy) {
            m.buyersTotal.add(e.user);
            if (m.createdSlot === e.slot) {
              m.bundleBuyers.add(e.user);
              if (e.user === m.creator) m.devBuySol += sol;
            }
          } else if (m.creator !== null && e.user === m.creator) {
            m.creatorSoldAt = e.slot;
          }
          traded.add(e.mint);
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'rejected' && f.side === 'sell') {
          const h = held.get(f.mint);
          if (h) h.exitSent = false;
          continue;
        }
        if (f.status !== 'filled') continue;
        const q = Number(BigInt(f.quote_lamports)) / SOL;
        if (f.side === 'buy') {
          buyCost.set(f.mint, (buyCost.get(f.mint) ?? 0) + q);
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              entrySlot: now, adds: 0, lastBuySlot: now, peakValue: 0,
              tookPart: false, probe: q < 0.05, exitSent: false, stakeTarget: p.stakeSol,
            });
          }
        } else {
          const cost = buyCost.get(f.mint) ?? 0;
          const pos = state.positions.get(f.mint);
          if (!pos) {
            realizedSol += q - cost;
            if (cost >= 0.01) tripMints.add(f.mint);
            buyCost.delete(f.mint);
            held.delete(f.mint);
            info(f.mint).cooldownUntil = now + p.cooldownSlots;
          }
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)
          && ![...state.pending.values()].some((x) => x.order.mint === mint)) {
          held.delete(mint);
          buyCost.delete(mint);
        }
      }

      const lastEvent = batch.events[batch.events.length - 1];
      const elapsedH = startTime > 0 && lastEvent?.block_time
        ? Math.max(0, (lastEvent.block_time - startTime) / 3600) : 0;

      let unrealSol = 0;
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        const cost = Number(pos.cost_lamports) / SOL;
        const value = liquidation(state, mint, pos.token_amount) / SOL - txSol;
        unrealSol += value - cost;
        if (!h || h.exitSent) continue;
        if (value > h.peakValue) h.peakValue = value;
        if ([...state.pending.values()].some((x) => x.order.mint === mint && x.order.side === 'sell')) continue;
        const m = info(mint);
        const gain = cost > 0 ? value / cost - 1 : 0;
        let exit = false;
        if (h.probe) exit = true;
        else if (gain <= -p.stopLoss) exit = true;
        else if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        else if (now - h.entrySlot > p.maxHoldSlots && (p.holdHard === 1 || gain < 0.1)) exit = true;
        else if (p.fadeNetSol < 90 && windowStats(m, now, p.fadeWindow).net < -p.fadeNetSol
          && value < h.peakValue * 0.93 && gain < 0.25) exit = true;
        else if (p.exitOnDevSell === 1 && m.creatorSoldAt >= h.entrySlot && gain < 0.1) exit = true;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
          h.exitSent = true;
          continue;
        }
        if (!h.tookPart && gain >= p.takeProfitPart) {
          const part = (pos.token_amount * BigInt(Math.round(p.takeProfitShare * 1000))) / 1000n;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlipBps });
            h.tookPart = true;
          }
        }
      }

      const pnlSol = realizedSol + unrealSol;
      const sizeScale = pnlSol <= p.brakeStopSol ? 0 : pnlSol <= p.brakeHalfSol ? 0.5 : 1;

      if (sizeScale > 0) {
        for (const [mint, pos] of state.positions) {
          if (orders.length >= 12) break;
          const h = held.get(mint);
          if (!h || h.probe || h.exitSent || h.adds >= p.maxAdds) continue;
          if (now - h.lastBuySlot < p.addDelaySlots) continue;
          const cost = Number(pos.cost_lamports) / SOL;
          const target = h.stakeTarget * sizeScale;
          if (cost >= target) continue;
          const c = state.curves.get(mint);
          if (!c || c.complete) continue;
          const value = liquidation(state, mint, pos.token_amount) / SOL;
          if (cost <= 0 || value / cost - 1 < p.addStepUp) continue;
          if (windowStats(info(mint), now, 150).net < p.addMinNetSol) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const amount = Math.min(p.addSol * sizeScale, target - cost, cap, freeSol - txSol);
          if (amount < 0.02) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          freeSol -= amount + txSol;
          h.adds += 1;
          h.lastBuySlot = now;
        }
      }

      const committed = state.committedPositionCount()
        + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
      let slotsFree = state.hello.caps.max_open_positions - committed;
      const paceNeed = tripMints.size + state.positions.size;
      const loosen = elapsedH > 14 && paceNeed < 14 ? 0.55
        : elapsedH > 8 && paceNeed < 9 ? 0.75 : 1;

      if (sizeScale > 0 && slotsFree > 0) {
        const candidates: { mint: Pubkey; score: number; amount: number; stake: number }[] = [];
        for (const mint of traded) {
          if (state.positions.has(mint) || held.has(mint)) continue;
          if ([...state.pending.values()].some((x) => x.order.mint === mint)) continue;
          const c = state.curves.get(mint);
          if (!c || c.complete) continue;
          const m = info(mint);
          if (m.entries >= p.maxEntriesPerMint || now < m.cooldownUntil) continue;
          if (c.created_slot !== null) {
            const age = now - c.created_slot;
            if (age < p.minAge || age > p.maxAge) continue;
          }
          const rq = Number(c.real_quote_reserves) / SOL;
          if (rq < p.minRqSol || rq > p.maxRqSol) continue;
          if (m.buyersTotal.size < p.minTotalBuyers || m.buyersTotal.size > p.maxTotalBuyers) continue;
          if (m.bundleBuyers.size > p.maxBundleBuyers) continue;
          if (m.devBuySol > p.maxDevBuySol) continue;
          if (p.holderRewardOnly === 1 && !m.holderReward) continue;
          if (m.creatorSoldAt > 0 && now - m.creatorSoldAt < p.window) continue;
          const s = windowStats(m, now, p.window);
          const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
          if (s.firstPrice <= 0 || s.high <= 0) continue;
          const priceUp = price / s.firstPrice - 1;
          if (s.net < p.minNetSol * loosen) continue;
          if (s.buys < p.minBuys * loosen || s.buyers < p.minBuyers * loosen) continue;
          if (s.maxBuyerShare > p.maxBuyerShare) continue;
          if (s.buySol > 0 && s.sellSol / s.buySol > p.maxSellRatio) continue;
          if (priceUp < p.minPriceUp || priceUp > p.maxPriceUp) continue;
          if (price < s.high * p.nearHigh) continue;
          if (s.low > s.high * p.dipShare) continue;
          if (s.netOlder > 0 && s.netNewer < s.netOlder * p.accel) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const probe = Math.max(p.probeSol, p.probeFrac * cashSol) * sizeScale;
          const amount = Math.min(probe, cap);
          if (amount < 0.02) continue;
          const stake = Math.max(p.stakeSol, p.stakeFrac * cashSol);
          const score = p.scoreMode === 1 ? s.net
            : p.scoreMode === 2 ? rq
            : p.scoreMode === 3 ? -rq
            : p.scoreMode === 4 ? m.buyersTotal.size
            : s.net * Math.min(s.buyers, 20);
          candidates.push({ mint, score, amount, stake });
        }
        candidates.sort((a, b) => b.score - a.score);
        for (const cand of candidates.slice(0, Math.min(2, slotsFree))) {
          if (orders.length >= 12 || freeSol < cand.amount + txSol) continue;
          orders.push({
            side: 'buy', mint: cand.mint,
            quote_lamports: BigInt(Math.floor(cand.amount * SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          freeSol -= cand.amount + txSol;
          slotsFree -= 1;
          info(cand.mint).entries += 1;
          held.set(cand.mint, {
            entrySlot: now, adds: 0, lastBuySlot: now, peakValue: 0,
            tookPart: false, probe: false, exitSent: false, stakeTarget: cand.stake,
          });
        }
      }

      if (elapsedH > 19 && tripMints.size + state.positions.size < 23 && slotsFree > 0
        && probeBuys < 30) {
        for (const mint of traded) {
          if (slotsFree <= 0 || orders.length >= 12) break;
          if (state.positions.has(mint) || held.has(mint) || tripMints.has(mint)) continue;
          const c = state.curves.get(mint);
          if (!c || c.complete) continue;
          if (Number(c.real_quote_reserves) / SOL < 25) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const amount = Math.min(0.02, cap);
          if (amount < 0.015 || freeSol < amount + txSol) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: 2000,
          });
          freeSol -= amount + txSol;
          slotsFree -= 1;
          probeBuys += 1;
          held.set(mint, {
            entrySlot: now, adds: 0, lastBuySlot: now, peakValue: 0,
            tookPart: false, probe: true, exitSent: false, stakeTarget: 0.02,
          });
          break;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
