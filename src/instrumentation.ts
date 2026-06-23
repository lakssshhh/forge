export async function register() {
  if (typeof globalThis.localStorage !== 'undefined' && !globalThis.localStorage.getItem) {
    // This deletes the broken Node proxy object on the server side
    // @ts-ignore
    globalThis.localStorage = undefined;
  }
}