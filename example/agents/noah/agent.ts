/**
 * noah: fair-anchored executable arbitrage around the starting basket.
 *
 * The score (ASCON rules §4.4.1) is a per-epoch z-score of P = V_K - V_0, and base balances are
 * marked at the reference (fair) price. So a fill whose executable price beats fair is profit
 * booked the moment it lands, and the starting basket (§4.2: 25k USDC + 8 WETH + 0.4 WBTC), which
 * every participant holds, is the neutral position -- drifting away from it is a bet against the
 * field. The strategy is therefore one rule, applied per base and venue:
 *
 *   trade only when the quote AT THE ACTUAL SIZE (quote.ts: QuoterV2 / querySwap / get_dy) clears
 *   fair by a margin, and size to the profit-maximising rung of a size ladder.
 *
 * The margin depends on direction. Moving *away* from the basket needs OPEN_EDGE_BPS (it takes on
 * relative beta and pays for fair being a block stale); moving *back* toward it needs only
 * RESTORE_EDGE_BPS. In a calm market that leaves the agent idle (measured on calm#101: the previous
 * mid-price/z-score version lost 170-430 USDC of alpha against a do-nothing baseline). In a crash or
 * spike (§3.2 regimes 6/8: a 15-22% fair gap while the pools still quote the old price) the same rule
 * sells into or buys out of the stale pools at size, bids hard for inclusion, and buys the basket
 * back once pools trade through fair. How far the open side may push inventory also scales with the
 * probe edge (devFracForEdge): a thin, barely-qualifying edge only unlocks a small slice of
 * maxDevFrac's room, the full room is reserved for a crash/spike-sized edge (measured: a ~41bps edge
 * in calm#101 used to reach the same full 8 WETH bound a crash edge would). In the last
 * CLOSE_OUT_BLOCKS of an epoch only restoring trades are allowed, and the restore tier's own
 * threshold/profit floor loosen into negative territory (closeOutRestoreEdgeBps /
 * closeOutMinProfitUsdc) so the epoch still ends near the basket rather than leaving deviation
 * that the scoring boundary would otherwise mark (measured: +-$1k of noise between frozen identical
 * twins in calm, traced to inventory that never made it back).
 *
 * Every branch logs a reason and signals (issue #101). Out of scope here: Aave, LST and the
 * regime 7/11 pools -- quote.ts only reads uniswap/balancer/curve markets. Liquity (eUSD) is a
 * second, independent candidate source (liquity.ts, ported from example/agents/redemption-arb):
 * finishing a redemption already in flight (redeem/sell/wrap/unwind) always takes priority over a
 * fresh trade, since holding eUSD or ETH across blocks while chasing an AMM edge is a price bet
 * nobody chose to take; a fresh eUSD buy is ranked against the AMM candidates on the same
 * profitUsdc basis and the better of the two is taken (never both in the same block). A fresh buy
 * is additionally gated off inside CLOSE_OUT_BLOCKS (same window as the AMM restore-only rule):
 * eUSD/DAI score at realizable (sell-it-all-now) value, not par, so a buy too late to redeem/sell
 * back to cash before the scoring boundary pays a markdown for nothing -- finishing one already in
 * flight is unaffected, only a fresh one is held back.
 *
 * GMX is a third, independent source, but a risk-reducer rather than a new opportunity (hedge.ts,
 * ported from example/agents/basis-arb's hedge leg): every block, before the AMM candidates below
 * are even built, flatten dev_WETH (inventory minus the basket, WETH only) against a GMX perp. The
 * perp marks at fair and the scorer values it at fair, so a hedged open position nets to ~0 delta
 * in the score as soon as the hedge lands, instead of carrying naked exposure until a restore trade
 * -- or the close-out window's forced, loss-eating convergence -- brings it back. Not GMX funding:
 * the deployed factor accrues on the order of 0.1bps of notional over a whole epoch, three orders
 * of magnitude under the 30bps an AMM leg pays (obs.protocols.gmx.fundingPerHourBps's own doc
 * comment), so decideHedge never sizes or times anything off it.
 *
 * JP: fair 基準・実サイズ見積もりの裁定。評価は fair 建てなので「実サイズの約定価格が fair を
 * 上回る（下回る）」分はその場で P に確定する。初期バスケットが中立なので、バスケットから離れる取引は
 * 高い閾値（OPEN）、戻す取引は低い閾値（RESTORE）。calm では何もせず、crash/spike では古い価格の
 * プールに実サイズで当て、強く入札する。バスケットから離れられる量もエッジの大きさに応じてスケールする
 * （薄いエッジではmaxDevFracの一部しか使えず、crash/spike級のエッジで初めて全量が使える）。エポック終盤は
 * 戻す取引だけで、かつ戻すための閾値・利益フロアが負の値まで緩む（戻しきれない在庫を採点境界で評価される
 * より、多少の損を払って戻す方が得という実測に基づく）。Liquity(eUSD)は独立した
 * もう一つの候補源（liquity.ts）: 前回までの償還の後始末（redeem/sell/wrap/unwind）は常に最優先、
 * 新規のeUSD購入はAMM候補とprofitUsdcで比較して良い方だけを採る。ただし新規購入はAMM側と同じ終盤窓で
 * 止める（eUSD/DAIは一括売却額で評価されるため、現金化し切れない買いは評価額を損するだけ）。
 * GMX(hedge.ts)はさらに独立した3つ目の経路だが、新しい機会ではなくリスク削減策: 毎ブロック、AMM候補を
 * 探す前に dev_WETH を GMX の perp でフラットにする。perp は fair で評価されるため、ヘッジが着弾した
 * 時点でスコア上のデルタはほぼ0になる（fundingは3桁小さいため狙わない）。
 */
import type { AgentAction, AgentContext, AgentObservation } from "@eris/sdk";
import { TOKENS } from "@eris/sdk/constants.js";
import { marketViews, type AgentVenue, type MarketView } from "../lib/markets.js";
import { decideHedge, type HedgeDecision } from "./hedge.js";
import { decideLiquity, LIQUITY_PARAMS, type LiquityDecision } from "./liquity.js";
import { quoteOut, type Side, type Venue } from "./quote.js";

// ---- tunables (one place, so a revision can change them as literals) ----
const PARAMS = {
  openEdgeBps: Number(process.env.NOAH_OPEN_EDGE_BPS ?? "40"), // min avg-fill edge vs fair, away from basket
  restoreEdgeBps: Number(process.env.NOAH_RESTORE_EDGE_BPS ?? "0"), // min avg-fill edge vs fair, back toward basket
  minProfitUsdc: Number(process.env.NOAH_MIN_PROFIT_USDC ?? "3"), // below this the gas and the stale fair eat it
  maxDevFrac: 1.0, // inventory may range over baseline x [1 - maxDevFrac, 1 + maxDevFrac]...
  fullDevEdgeBps: 300, // ...but only at this probe edge or above; scales linearly down from here,
  // so a barely-qualifying edge (near openEdgeBps) only unlocks a small slice of that room and the
  // full room is reserved for crash/spike-sized edges. Measured problem this fixes: calm#101 let a
  // ~41bps edge drift inventory out to the full 8 WETH deviation bound, same as a crash-sized one.
  ladder: [0.05, 0.1, 0.2, 0.35, 0.5, 0.75, 1.0], // fractions of the available room, quoted in order
  maxLegs: 4,
  slipFracOfEdge: 0.5, // slippage bound = this share of the quoted edge...
  minSlipBps: 10,
  maxSlipBps: 300, // ...clamped to this band
  ceilFraction: Number(process.env.NOAH_CEIL_FRACTION ?? "0.5"), // max share of profit bid as priority fee
  bigProfitUsdc: 100, // at or above this, bid the full ceiling: crash/spike edges go to the highest bid
  gasBudgetEth: 0.5, // of the 1 ETH gas stipend (rules §4.2); ETH is marked into V too
  closeOutBlocks: 30,
  // Inside the close-out window, restoring is worth a small loss rather than leftover deviation
  // into the scoring boundary (measured: ±$1k of noise between frozen identical twins in calm,
  // traced to inventory that never made it back to the basket). Outside the window, restoreEdgeBps
  // / minProfitUsdc above still apply unchanged -- these two only replace them once closing out.
  closeOutRestoreEdgeBps: -15, // may be negative: allowed to pay up to this against fair to restore
  closeOutMinProfitUsdc: -25, // may be negative: the floor profitUsdc may fall to while restoring
};

const GAS_PER_LEG = 200_000n;
const ONE_GWEI = 1_000_000_000n;

// Only the close-out overrides above may be negative -- everything else negative is a config bug.
const ALLOW_NEGATIVE_PARAMS = new Set<string>(["closeOutRestoreEdgeBps", "closeOutMinProfitUsdc"]);
for (const [k, v] of Object.entries(PARAMS)) {
  if (typeof v === "number" && (!Number.isFinite(v) || (v < 0 && !ALLOW_NEGATIVE_PARAMS.has(k)))) {
    process.stderr.write(`noah: invalid PARAMS.${k}: ${v}\n`);
    process.exit(1);
  }
}

// ---- epoch-local state, kept on globalThis, not a module-level variable ----
//
// improve mode replaces this module's file whenever the LLM writes a change (ADR 0018):
// strategyRunner.ts's `setSource`/`start` discard the old worker and spawn a new one importing the
// new file, which re-runs every module-level initializer from scratch. A module-level Map/let would
// silently re-pin "the basket" to whatever inventory the agent happened to be holding at that
// moment -- the conservative-looking failure that is actually the dangerous one, because dev_<base>
// would read 0 right after the reload even with real inventory far from the true starting basket,
// and the close-out window would then force convergence toward the wrong target. (Ported from
// basis-arb's own header, which documents the same bug for the same reason: that strategy's hedge
// state was module-level until this was measured.) globalThis survives the reload; only a true
// process restart (a fresh epoch, or the back-off path after repeated worker failures) resets it.
const STATE_KEY = "__erisNoahState";

type NoahState = {
  baselineByBase: Record<string, string>;
  gasSpentWei: string;
  // Liquity side's own baselines. redemption-arb can fix these once at the start of the run, because
  // it never touches WETH/ETH any other way. noah cannot: its own AMM side buys and sells WETH on
  // every open/restore trade, so a baseline fixed once would make ordinary AMM inventory look like
  // redemption proceeds forever after -- exactly what happened on the first local test (the Liquity
  // branch's `unwind` fired every block from early on, each time undoing whatever the AMM side had
  // just bought). The fix: track the live balance by default (so an AMM-driven move is never "above
  // baseline"), and only freeze it for the one block where a redemption is in flight, so that block's
  // increase -- and only that one -- reads as proceeds.
  liquityBaselineEthWei: string | null;
  liquityBaselineWethWei: string | null;
  awaitingRedeemProceeds: boolean;
};

function state(): NoahState {
  const g = globalThis as unknown as Record<string, NoahState | undefined>;
  return (g[STATE_KEY] ??= {
    baselineByBase: {},
    gasSpentWei: "0",
    liquityBaselineEthWei: null,
    liquityBaselineWethWei: null,
    awaitingRedeemProceeds: false,
  });
}

function baselineOf(base: string, balance: bigint): bigint {
  const s = state();
  if (!(base in s.baselineByBase)) s.baselineByBase[base] = balance.toString();
  return BigInt(s.baselineByBase[base]);
}

const toFloat = (raw: bigint, decimals: number): number => Number(raw) / 10 ** decimals;
const toRaw = (x: number, decimals: number): bigint =>
  BigInt(Math.max(0, Math.floor(x * 10 ** decimals)));

type Candidate = {
  base: string;
  venue: AgentVenue;
  side: Side;
  isRestore: boolean;
  amountIn: bigint;
  fillPx: number; // USDC per base at the quoted size
  edgeBps: number; // fill vs fair, positive = in our favour
  profitUsdc: number; // vs fair, before gas
};

// Probe-size price from the observation: a cheap pre-filter so only venues that could clear the
// margin are quoted at size.
function probePx(v: AgentVenue, side: Side): number {
  const fee = v.feeBps / 10_000;
  if (side === "sell") return v.sellPrice ?? v.price * (1 - fee);
  return v.buyPrice ?? v.price / (1 - fee);
}

function edgeBpsOf(side: Side, fillPx: number, fair: number): number {
  return (side === "sell" ? fillPx / fair - 1 : 1 - fillPx / fair) * 10_000;
}

// How far PARAMS.maxDevFrac's room is actually open, scaled by the probe edge that would be moving
// into it: a bare-minimum edge (near openEdgeBps) only unlocks a small slice, the full band is
// reserved for a crash/spike-sized edge. Based on the cheap probe price, same as the threshold
// gate below it feeds -- the ladder inside that room still re-checks the real at-size edge.
function devFracForEdge(probeEdgeBps: number): number {
  const frac = probeEdgeBps / PARAMS.fullDevEdgeBps;
  return Math.max(0, Math.min(PARAMS.maxDevFrac, frac * PARAMS.maxDevFrac));
}

// How much may move in this direction, in the INPUT token's raw units (base for a sell, USDC for a
// buy): `restoreRoom` only back to the basket, `openRoom` out to `devFrac`'s share of the deviation
// bound (or, while closing out, no further than the basket either).
function roomFor(
  view: MarketView,
  side: Side,
  usdcBal: bigint,
  isClosingOut: boolean,
  devFrac: number,
): { restoreRoom: bigint; openRoom: bigint } {
  const inv = BigInt(view.baseBalanceWei || "0");
  const baseline = baselineOf(view.base, inv);
  const dev = toRaw(toFloat(baseline, view.baseDecimals) * devFrac, view.baseDecimals);
  if (side === "sell") {
    const restore = inv > baseline ? inv - baseline : 0n;
    const floor = baseline > dev ? baseline - dev : 0n;
    const open = isClosingOut ? restore : inv > floor ? inv - floor : 0n;
    return { restoreRoom: restore, openRoom: open };
  }
  const usdcFor = (baseRaw: bigint): bigint =>
    toRaw(toFloat(baseRaw, view.baseDecimals) * view.fair, 6);
  const cap = (x: bigint): bigint => (x < usdcBal ? x : usdcBal);
  const restore = inv < baseline ? usdcFor(baseline - inv) : 0n;
  const ceiling = baseline + dev;
  const open = isClosingOut ? restore : inv < ceiling ? usdcFor(ceiling - inv) : 0n;
  return { restoreRoom: cap(restore), openRoom: cap(open) };
}

// Quote a ladder of sizes and keep the rung with the highest profit whose average fill still
// clears the margin. Profit is concave in size, so the ladder stops at the first rung that is worse.
async function bestRung(
  ctx: AgentContext,
  view: MarketView,
  venue: AgentVenue,
  side: Side,
  room: bigint,
  thresholdBps: number,
  problems: string[],
): Promise<{ amountIn: bigint; fillPx: number; edgeBps: number; profitUsdc: number } | null> {
  let best: { amountIn: bigint; fillPx: number; edgeBps: number; profitUsdc: number } | null = null;
  for (const frac of PARAMS.ladder) {
    const amountIn = (room * BigInt(Math.round(frac * 10_000))) / 10_000n;
    if (amountIn <= 0n) continue;
    const q = await quoteOut(ctx.publicClient, venue.protocol as Venue, view.base, side, amountIn);
    if (!q.ok) {
      problems.push(q.error);
      break;
    }
    const baseAmt = toFloat(side === "sell" ? amountIn : q.out, view.baseDecimals);
    const usdcAmt = toFloat(side === "sell" ? q.out : amountIn, 6);
    if (!(baseAmt > 0)) break;
    const fillPx = usdcAmt / baseAmt;
    const edgeBps = edgeBpsOf(side, fillPx, view.fair);
    const profitUsdc = side === "sell" ? usdcAmt - baseAmt * view.fair : baseAmt * view.fair - usdcAmt;
    if (edgeBps < thresholdBps) break;
    if (best && profitUsdc <= best.profitUsdc) break;
    best = { amountIn, fillPx, edgeBps, profitUsdc };
  }
  return best;
}

async function candidatesFor(
  ctx: AgentContext,
  view: MarketView,
  usdcBal: bigint,
  isClosingOut: boolean,
  problems: string[],
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  // Close-out replaces the restore tier's own floors with a convergence-forcing pair (may run at a
  // small loss); the open tier's floor is unchanged (closing out already caps its room to the
  // restore amount in roomFor, so a real "open" trade cannot happen there regardless).
  const restoreThresholdBps = isClosingOut ? PARAMS.closeOutRestoreEdgeBps : PARAMS.restoreEdgeBps;
  const restoreMinProfitUsdc = isClosingOut ? PARAMS.closeOutMinProfitUsdc : PARAMS.minProfitUsdc;
  for (const side of ["sell", "buy"] as const) {
    // Venues are quoted in parallel: in a crash every venue is a candidate, and a sequential ladder
    // over all of them is what would run into the 5 s decide limit (rules §2.3). devFrac is
    // per-venue (each has its own probe edge), so roomFor moves inside the same loop.
    const perVenue = await Promise.all(
      view.venues.map(async (venue): Promise<Candidate | null> => {
        const probeEdge = edgeBpsOf(side, probePx(venue, side), view.fair);
        const r = roomFor(view, side, usdcBal, isClosingOut, devFracForEdge(probeEdge));
        // Try the open margin first (it allows the larger room), then fall back to restoring only.
        const tiers = [
          { room: r.openRoom, thresholdBps: PARAMS.openEdgeBps, minProfitUsdc: PARAMS.minProfitUsdc, isRestore: false },
          { room: r.restoreRoom, thresholdBps: restoreThresholdBps, minProfitUsdc: restoreMinProfitUsdc, isRestore: true },
        ];
        for (const tier of tiers) {
          if (tier.room <= 0n || probeEdge < tier.thresholdBps) continue;
          const rung = await bestRung(ctx, view, venue, side, tier.room, tier.thresholdBps, problems);
          if (!rung || rung.profitUsdc < tier.minProfitUsdc) continue;
          return { base: view.base, venue, side, isRestore: tier.isRestore, ...rung };
        }
        return null;
      }),
    );
    let best: Candidate | null = null;
    for (const c of perVenue) if (c && (!best || c.profitUsdc > best.profitUsdc)) best = c;
    if (best) out.push(best);
  }
  return out;
}

// Priority fee: the minimum that beats the last block's top competitor for ordinary edges; the
// whole ceiling for big ones (a crash gap is winner-take-most). Never more than ceilFraction of the
// profit, never past the epoch's gas budget.
function bidFor(obs: AgentObservation, profitUsdc: number, legs: number): bigint | null {
  const minBid = BigInt(obs.limits.defaultPriorityFeePerGasWei);
  const maxBid = BigInt(obs.limits.maxPriorityFeePerGasWei);
  const gasUnits = GAS_PER_LEG * BigInt(legs);
  const ethPx = obs.fairPriceUsdcPerWeth;
  const profitWei = BigInt(Math.max(0, Math.floor((profitUsdc / ethPx) * 1e9))) * ONE_GWEI;
  const ceiling = (profitWei * BigInt(Math.floor(PARAMS.ceilFraction * 10_000))) / 10_000n / gasUnits;
  if (ceiling < minBid) return null;
  const competitorMax = BigInt(obs.competition?.maxCompetitorPriorityFeeWei ?? "0");
  let bid =
    profitUsdc >= PARAMS.bigProfitUsdc ? ceiling : competitorMax + competitorMax / 5n + minBid;
  if (bid > ceiling) bid = ceiling;
  if (bid < minBid) bid = minBid;
  if (bid > maxBid) bid = maxBid;
  const budgetWei = BigInt(Math.floor(PARAMS.gasBudgetEth * 1e9)) * ONE_GWEI;
  if (BigInt(state().gasSpentWei) + bid * gasUnits > budgetWei) bid = minBid;
  return bid;
}

function slipBps(edgeBps: number): number {
  return Math.round(
    Math.min(PARAMS.maxSlipBps, Math.max(PARAMS.minSlipBps, edgeBps * PARAMS.slipFracOfEdge)),
  );
}

// The non-"buy" kinds are a 1:1 port of redemption-arb's own action mapping (same action types,
// same fields). "buy" is folded in too so callers have one place to build a Liquity action from a
// decision; "hold" has no action (callers check for it before reaching here).
function liquityAction(decision: LiquityDecision, fee: string): Record<string, unknown> | null {
  switch (decision.kind) {
    case "buy":
      return {
        type: "liquitySwapEusd",
        tokenIn: "USDC",
        amountIn: decision.usdcIn.toString(),
        slippageBps: LIQUITY_PARAMS.slippageBps,
        maxPriorityFeePerGasWei: fee,
      };
    case "sell":
      return {
        type: "liquitySwapEusd",
        tokenIn: "EUSD",
        amountIn: decision.eusdIn.toString(),
        slippageBps: LIQUITY_PARAMS.slippageBps,
        maxPriorityFeePerGasWei: fee,
      };
    case "redeem":
      return {
        type: "liquityRedeem",
        amountEusdWei: decision.eusdIn.toString(),
        maxPriorityFeePerGasWei: fee,
      };
    case "wrap":
      return {
        type: "rawTx",
        tx: { to: TOKENS.WETH.address, data: "0xd0e30db0", value: decision.ethWei.toString() },
        maxPriorityFeePerGasWei: fee,
      };
    case "unwind":
      return {
        type: "swap",
        tokenIn: "WETH",
        amountIn: decision.wethWei.toString(),
        slippageBps: LIQUITY_PARAMS.slippageBps,
        maxPriorityFeePerGasWei: fee,
      };
    default:
      return null;
  }
}

function legAction(c: Candidate): Record<string, unknown> {
  const leg: Record<string, unknown> = {
    type: c.venue.swapType,
    tokenIn: c.side === "sell" ? c.base : "USDC",
    amountIn: c.amountIn.toString(),
    slippageBps: slipBps(c.edgeBps),
  };
  if (c.base !== "WETH") leg.base = c.base;
  return leg;
}

export async function decide(
  obs: AgentObservation,
  ctx: AgentContext,
): Promise<AgentAction | Record<string, unknown> | null> {
  const round = obs.round;
  const signals: Record<string, number> = {};
  const problems: string[] = [];
  const noop = (reason: string): AgentAction => {
    const action: AgentAction = { type: "noop", reason };
    ctx.log({ round, action, reason, signals, ...(problems.length ? { state: { problems } } : {}) });
    return action;
  };

  if (!(obs.fairPriceUsdcPerWeth > 0)) return noop("invalid fair price");
  const usdcBal = BigInt(obs.balances.usdcUnits || "0");
  const fee = obs.limits.defaultPriorityFeePerGasWei;

  // Computed before the Liquity branch (not just the AMM one below) because a fresh eUSD buy needs
  // it too: it takes a few blocks to round-trip back to cash, and eUSD held into the scoring
  // boundary is marked at its realizable value, not par (see liquity.ts's `closingOut` comment).
  const isClosingOut =
    typeof obs.blocksRemaining === "number" && obs.blocksRemaining <= PARAMS.closeOutBlocks;
  signals.closingOut = isClosingOut ? 1 : 0;

  // Liquity: finish any position already open before anything else -- holding eUSD or ETH across
  // blocks while chasing an AMM edge is a price bet nobody chose to take (same ordering as
  // redemption-arb's own decideRedemption). A fresh buy is held back to compare against the AMM
  // candidates below instead of taken unconditionally.
  type LiquityBuy = Extract<LiquityDecision, { kind: "buy" }>;
  let liquityBuy: LiquityBuy | null = null;
  const liquity = obs.protocols.liquity;
  if (liquity) {
    const s = state();
    const ethWei = BigInt(obs.balances.ethWei || "0");
    const liqWethWei = BigInt(obs.balances.wethWei || "0");
    // Track the live balance unless a redemption is in flight (see the comment on the state
    // above) -- otherwise re-baseline every call, so only that one block's increase can ever look
    // like proceeds.
    if (!s.awaitingRedeemProceeds || s.liquityBaselineEthWei === null)
      s.liquityBaselineEthWei = ethWei.toString();
    if (!s.awaitingRedeemProceeds || s.liquityBaselineWethWei === null)
      s.liquityBaselineWethWei = liqWethWei.toString();
    const ld = decideLiquity({
      liquity,
      usdcUnits: usdcBal,
      wethWei: liqWethWei,
      ethWei,
      ethBaselineWei: BigInt(s.liquityBaselineEthWei),
      wethBaselineWei: BigInt(s.liquityBaselineWethWei),
      canSellEth: obs.enabledProtocols.includes("uniswap"),
      closingOut: isClosingOut,
    });
    signals.eusd = Number(liquity.eusdBalanceWei) / 1e18;
    signals.discountBps = liquity.discountBps;
    if (ld.kind === "buy") {
      liquityBuy = ld;
    } else if (ld.kind !== "hold") {
      // unwind/wrap close out what redeem opened -- resume tracking the live balance from here.
      s.awaitingRedeemProceeds = ld.kind === "redeem";
      const action = liquityAction(ld, fee) ?? { type: "noop", reason: `liquity ${ld.kind}` };
      ctx.log({ round, action, signals, reason: `liquity ${ld.kind}` });
      return action;
    }
  }

  // GMX hedge: flatten the WETH delta noah's own AMM trades have created before looking for a new
  // opportunity (same "finish existing risk before taking on more" ordering as the Liquity branch
  // above -- see hedge.ts's header for why). Computed from fairPriceUsdcPerWeth/balances.wethWei
  // directly rather than from the AMM candidate loop below, which has not run yet.
  const wethBalHedge = BigInt(obs.balances.wethWei || "0");
  const devWethUsd =
    (toFloat(wethBalHedge, 18) - toFloat(baselineOf("WETH", wethBalHedge), 18)) *
    obs.fairPriceUsdcPerWeth;
  const hedge: HedgeDecision = decideHedge({ obs, devWethUsd, usdcUnits: usdcBal, fee });
  if (hedge.kind === "adjust") {
    signals.devWethUsd = devWethUsd;
    signals.hedgeDeltaUsd = hedge.deltaUsd;
    ctx.log({
      round,
      action: hedge.action,
      signals,
      reason: `gmx hedge ${hedge.deltaUsd >= 0 ? "+" : ""}${hedge.deltaUsd.toFixed(0)} USD (dev_WETH ${devWethUsd.toFixed(0)} USD)`,
    });
    return hedge.action;
  }

  const views = marketViews(obs);
  if (views.length === 0 && !liquityBuy) return noop("no venue quoting any base");

  const candidates: Candidate[] = [];
  for (const view of views) {
    const inv = BigInt(view.baseBalanceWei || "0");
    const baseline = baselineOf(view.base, inv);
    signals[`dev_${view.base}`] =
      toFloat(inv, view.baseDecimals) - toFloat(baseline, view.baseDecimals);
    candidates.push(...(await candidatesFor(ctx, view, usdcBal, isClosingOut, problems)));
  }
  candidates.sort((a, b) => b.profitUsdc - a.profitUsdc);

  // The better of the two venues wins outright -- a Liquity buy never shares a block with an AMM
  // leg (neither strategy's sizing accounts for the other spending the same USDC balance).
  if (liquityBuy && liquityBuy.profitUsdc >= (candidates[0]?.profitUsdc ?? -Infinity)) {
    const action = liquityAction(liquityBuy, fee) as Record<string, unknown>;
    signals.profitUsdc = liquityBuy.profitUsdc;
    signals.maxEdgeBps = liquityBuy.edgeBps;
    ctx.log({
      round,
      action,
      signals,
      reason: `liquity buy ${liquityBuy.edgeBps.toFixed(0)}bps +${liquityBuy.profitUsdc.toFixed(2)}`,
    });
    return action;
  }

  if (candidates.length === 0) return noop("no fill clears fair by the margin at any size");

  // One leg per (base, venue): two legs on one pool would quote against the same state twice.
  const seen = new Set<string>();
  const legs = candidates.filter((c) => {
    const key = `${c.base}:${c.venue.protocol}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, PARAMS.maxLegs);

  const profitUsdc = legs.reduce((s, c) => s + c.profitUsdc, 0);
  const bid = bidFor(obs, profitUsdc, legs.length);
  if (bid === null) return noop(`edge +${profitUsdc.toFixed(2)} USDC too thin for the floor bid`);
  const gasState = state();
  gasState.gasSpentWei = (
    BigInt(gasState.gasSpentWei) +
    bid * GAS_PER_LEG * BigInt(legs.length)
  ).toString();

  signals.legs = legs.length;
  signals.profitUsdc = profitUsdc;
  signals.maxEdgeBps = Math.max(...legs.map((c) => c.edgeBps));
  signals.bidGwei = Number(bid) / 1e9;
  signals.restoring = legs.every((c) => c.isRestore) ? 1 : 0;

  const leaves = legs.map(legAction);
  const action: Record<string, unknown> =
    leaves.length === 1
      ? { ...leaves[0], maxPriorityFeePerGasWei: bid.toString() }
      : { type: "bundle", actions: leaves, maxPriorityFeePerGasWei: bid.toString() };
  const describe = legs
    .map((c) => `${c.side} ${c.base}@${c.venue.protocol} ${c.edgeBps.toFixed(0)}bps +${c.profitUsdc.toFixed(2)}${c.isRestore ? " (restore)" : ""}`)
    .join("; ");
  ctx.log({ round, action, signals, reason: describe });
  return action;
}
