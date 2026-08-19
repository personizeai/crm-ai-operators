/** Properties-only /memory/save became model-free here, and every identity key kind resolves. */
export const MIN_GATEWAY_VERSION = "0.6.14";

function parts(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function checkGatewayVersion(version: string): { ok: boolean; message?: string } {
  const actual = parts(version);
  const floor = parts(MIN_GATEWAY_VERSION)!;
  if (!actual) {
    return { ok: true, message: `Could not read a gateway version from "${version}" - proceeding, but verify it is >= ${MIN_GATEWAY_VERSION}.` };
  }
  for (let i = 0; i < 3; i++) {
    if (actual[i] > floor[i]) return { ok: true };
    if (actual[i] < floor[i]) {
      return {
        ok: false,
        message: `Gateway ${version} is below the required ${MIN_GATEWAY_VERSION}: properties-only writes are rejected and non-email identity keys do not resolve on retrieve. Upgrade the gateway image.`,
      };
    }
  }
  return { ok: true };
}
