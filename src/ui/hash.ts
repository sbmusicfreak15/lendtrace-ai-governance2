/** SHA-256 of a file as hex, with the browser's own implementation. */
export async function sha256Bytes(b: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource)), (x) => x.toString(16).padStart(2, "0")).join("");
}
