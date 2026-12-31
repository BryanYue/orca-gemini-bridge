// Gemini.app only exists on macOS and the App is refused anywhere else, so test files that drive it
// with fakes import this to say where they are. CI runs them on Linux.
import { pretendPlatform } from './platform.ts'

pretendPlatform('darwin')
