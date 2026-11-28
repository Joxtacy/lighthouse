import type { PrintJSON } from "../../src/ap/protocol.ts";

export async function fixture(name: string): Promise<PrintJSON> {
  return Bun.file(new URL(`./printjson/${name}.json`, import.meta.url)).json();
}
