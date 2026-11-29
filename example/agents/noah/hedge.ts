/**
 * noah's GMX hedge -- flattens the WETH delta noah's own AMM trades create, so an open position no
 * longer has to survive naked until a restore trade (or the close-out window's forced, loss-eating
 * convergence) brings it back to the basket. GMX's perp marks at fair and the scorer values it at
 * fair too, so a position hedged here nets to ~0 delta in the score the moment the hedge lands --
 * the dislocation noah's AMM leg captured is booked on entry, not on a round trip back through the
 * basket. Ported from example/agents/basis-arb's hedge leg (same order shape, same pending-order
 * and collateral handling), retargeted at noah's own `dev_WETH` (inventory minus the starting
 * basket, which agent.ts already tracks) instead of basis-arb's separately tracked "acquired"
 * baseline -- there is only one thing to hedge here, not a pair the strategy itself opened.
 *
 * WETH only, same restriction basis-arb carries: WBTC is a separate GMX market
 * (protocols.gmx.markets) and wiring a second hedge before this one is measured would mean two
 * uncalibrated instruments at once.
 *
 * Not GMX funding. Read obs.protocols.gmx.fundingPerHourBps's own doc comment (sdk/src/types.ts) or
 * basis-arb's header: at the deployed factor a whole 360-block epoch accrues ~0.14bps of notional
 * on a one-sided book -- three orders of magnitude under the 30bps an AMM leg pays. It is a
 * cost/skew signal, not income on this clock, so this module never tries to hold the hedge for the
 * funding side of it; sizing and timing are driven only by dev_WETH.
 *
 * State survives a self-revision reload on globalThis, not a module-level variable. improve mode
 * replaces this module's file whenever the LLM writes a change (ADR 0018): strategyRunner discards
 * the old worker and spawns a new one importing the new file (strategyRunner.ts's `setSource` /
 * `start`), which re-runs every module-level initializer from scratch. A module-level pending-order
 * record would re-zero right when it exists specifically to stop the next call from double-counting
 * an order already in flight -- the same failure basis-arb's own header documents (23 increases and
 * 22 decreases against 8 AMM legs, measured, before it moved this state to globalThis).
 */
import type { AgentObservation } from "@eris/sdk";

export const HEDGE_PARAMS = {
  toleranceUsd: Number(process.env.NOAH_HEDGE_TOL_USD ?? "150"),
  leverage: Math.max(1, Number(process.env.NOAH_HEDGE_LEVERAGE ?? "2")),
  maxOrderUsd: Number(process.env.NOAH_HEDGE_MAX_ORDER_USD ?? "50000"),
  pendingTtlRounds: 3,
};

for (const [k, v] of Object.entries(HEDGE_PARAMS)) {
  if (!Number.isFinite(v) || v < 0) {
    process.stderr.write(`noah/hedge: invalid HEDGE_PARAMS.${k}: ${v}\n`);
    process.exit(1);
  }
}

const USD_1E30 = 1e30;
const PENDING_KEY = "__erisNoahHedgePending";

type Pending = { signedUsd: number; sinceRound: number; observedUsd: number };

// Signed perp exposure in USD: positive = long, negative = short.
function perpSignedUsd(obs: AgentObservation): number {
  const pos = obs.protocols?.gmx?.position;
  if (!pos) return 0;
  const size = Number(pos.sizeUsd) / USD_1E30;
  return pos.isLong ? size : -size;
}

// A hedge order lands a block after the keeper executes it, so the position it creates is
// invisible in the observation for at least a couple of rounds. Sizing the next hedge off the
// observed position alone would re-send the same order until it appears. Cleared either when the
// observed position moves (it arrived) or after pendingTtlRounds (it did not, and continuing to
// subtract it would leave the agent permanently unhedged).
function pendingSignedUsd(obs: AgentObservation, observedUsd: number): number {
  const g = globalThis as unknown as Record<string, Pending | undefined>;
  const p = g[PENDING_KEY];
  if (!p) return 0;
  const landed = Math.abs(observedUsd - p.observedUsd) > 1e-6;
  const expired = obs.round - p.sinceRound >= HEDGE_PARAMS.pendingTtlRounds;
  if (landed || expired) {
    g[PENDING_KEY] = undefined;
    return 0;
  }
  return p.signedUsd;
}

function rememberPending(obs: AgentObservation, signedUsd: number, observedUsd: number): void {
  const g = globalThis as unknown as Record<string, Pending | undefined>;
  g[PENDING_KEY] = { signedUsd, sinceRound: obs.round, observedUsd };
}

function usdTo1e30(usd: number): string {
  return BigInt(Math.max(0, Math.floor(usd * 1e6))).toString() + "0".repeat(24);
}

// The signed exposure a submitted order will add once it executes, derived from the order itself
// (not the intended gap) so a size HEDGE_PARAMS.maxOrderUsd clipped is recorded at what was
// actually sent.
function hedgeDeltaUsd(action: Record<string, unknown>): number {
  const size = Number(action.sizeDeltaUsd) / USD_1E30;
  const isLong = action.isLong === true;
  const sign = action.type === "gmxDecrease" ? -1 : 1;
  return sign * (isLong ? size : -size);
}

function hedgeAction(
  obs: AgentObservation,
  currentSignedUsd: number,
  gapUsd: number,
  usdcUnits: bigint,
  fee: string,
): Record<string, unknown> | null {
  const holdingLong = currentSignedUsd > 0;
  const holdingSize = Math.abs(currentSignedUsd);
  const wantSigned = currentSignedUsd + gapUsd;
  // Opposite signs: close what is there before opening the other side -- the account carries one
  // position per market, and a hedge that cannot see half its book cannot hedge.
  const flipping = holdingSize > 0 && Math.sign(wantSigned) === -Math.sign(currentSignedUsd);
  const reducing = holdingSize > 0 && Math.abs(wantSigned) < holdingSize;

  if (flipping || reducing) {
    const sizeUsd = Math.min(
      flipping ? holdingSize : Math.min(holdingSize, Math.abs(gapUsd)),
      HEDGE_PARAMS.maxOrderUsd,
    );
    if (sizeUsd <= 0) return null;
    // Take collateral back in proportion to the size being closed -- leaving it in ratchets USDC
    // into the position with every decrease, draining the balance the AMM side needs.
    const pos = obs.protocols?.gmx?.position;
    const collateralUnits = BigInt(pos?.collateralAmount ?? "0");
    const frac = Math.min(1, sizeUsd / holdingSize);
    const collateralDelta = (collateralUnits * BigInt(Math.round(frac * 10_000))) / 10_000n;
    return {
      type: "gmxDecrease",
      isLong: holdingLong,
      base: "WETH",
      collateral: "USDC",
      collateralDeltaAmount: collateralDelta.toString(),
      sizeDeltaUsd: usdTo1e30(sizeUsd),
      maxPriorityFeePerGasWei: fee,
    };
  }

  // Growing the position (or opening it).
  const sizeUsd = Math.min(Math.abs(gapUsd), HEDGE_PARAMS.maxOrderUsd);
  if (sizeUsd <= 0) return null;
  const collateralUsdc = BigInt(Math.floor((sizeUsd / HEDGE_PARAMS.leverage) * 1e6));
  if (collateralUsdc <= 0n || collateralUsdc > usdcUnits) return null;
  return {
    type: "gmxIncrease",
    isLong: wantSigned > 0,
    base: "WETH",
    collateral: "USDC",
    collateralAmount: collateralUsdc.toString(),
    sizeDeltaUsd: usdTo1e30(sizeUsd),
    maxPriorityFeePerGasWei: fee,
  };
}

export type HedgeDecision =
  | { kind: "adjust"; action: Record<string, unknown>; deltaUsd: number }
  | { kind: "pending" }
  | { kind: "hold"; reason: string };

/**
 * devWethUsd: dev_WETH (inventory minus basket, base units) already converted to USD at fair --
 * positive means holding more WETH than the basket (a de-facto long against the field), so the
 * perp must carry the opposite sign to flatten it.
 */
export function decideHedge(input: {
  obs: AgentObservation;
  devWethUsd: number;
  usdcUnits: bigint;
  fee: string;
}): HedgeDecision {
  const { obs, devWethUsd, usdcUnits, fee } = input;
  if (!obs.protocols?.gmx) return { kind: "hold", reason: "gmx venue not enabled in this run" };

  const targetUsd = -devWethUsd;
  const observedUsd = perpSignedUsd(obs);
  const pending = pendingSignedUsd(obs, observedUsd);
  if (pending !== 0) return { kind: "pending" };
  const gapUsd = targetUsd - observedUsd;

  if (Math.abs(gapUsd) <= HEDGE_PARAMS.toleranceUsd) {
    return { kind: "hold", reason: `hedge gap ${gapUsd.toFixed(0)} USD within tolerance` };
  }

  const action = hedgeAction(obs, observedUsd, gapUsd, usdcUnits, fee);
  if (!action) {
    return {
      kind: "hold",
      reason: `hedge gap ${gapUsd.toFixed(0)} USD unaffordable (insufficient USDC collateral)`,
    };
  }
  const deltaUsd = hedgeDeltaUsd(action);
  rememberPending(obs, deltaUsd, observedUsd);
  return { kind: "adjust", action, deltaUsd };
}
