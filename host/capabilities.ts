/** Older extensions and registry entries predate the capability field. */
export function supportsCdp(info: { cdp?: boolean }): boolean {
  return info.cdp !== false;
}
