/** Makes process.platform read as `platform` until the returned function restores it. */
export function pretendPlatform(platform: NodeJS.Platform): () => void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...original, value: platform })
  return () => {
    Object.defineProperty(process, 'platform', original)
  }
}

export async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T> | T): Promise<T> {
  const restore = pretendPlatform(platform)
  try {
    return await run()
  } finally {
    restore()
  }
}
