/**
 * Zero-dependency ISO/IEC 18004 QR-Code encoder & SVG renderer.
 * Supports UTF-8 Byte mode, Versions 1..10, Error Correction Level M (up to 213 bytes).
 */

interface QrVersionSpec {
  version: number
  size: number
  dataCodewords: number
  ecPerBlock: number
  group1Blocks: number
  group1DataLen: number
  group2Blocks: number
  group2DataLen: number
  alignmentCenters: readonly number[]
}

// Exact ISO/IEC 18004 Version 1..10 ECC-M specification table
const VERSION_SPECS_M: readonly QrVersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 16, ecPerBlock: 10, group1Blocks: 1, group1DataLen: 16, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [] },
  { version: 2, size: 25, dataCodewords: 28, ecPerBlock: 16, group1Blocks: 1, group1DataLen: 28, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [6, 18] },
  { version: 3, size: 29, dataCodewords: 44, ecPerBlock: 26, group1Blocks: 1, group1DataLen: 44, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [6, 22] },
  { version: 4, size: 33, dataCodewords: 64, ecPerBlock: 18, group1Blocks: 2, group1DataLen: 32, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [6, 26] },
  { version: 5, size: 37, dataCodewords: 86, ecPerBlock: 24, group1Blocks: 2, group1DataLen: 43, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [6, 30] },
  { version: 6, size: 41, dataCodewords: 108, ecPerBlock: 16, group1Blocks: 4, group1DataLen: 27, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [6, 34] },
  { version: 7, size: 45, dataCodewords: 124, ecPerBlock: 18, group1Blocks: 4, group1DataLen: 31, group2Blocks: 0, group2DataLen: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, size: 49, dataCodewords: 154, ecPerBlock: 22, group1Blocks: 2, group1DataLen: 38, group2Blocks: 2, group2DataLen: 39, alignmentCenters: [6, 24, 42] },
  { version: 9, size: 53, dataCodewords: 182, ecPerBlock: 22, group1Blocks: 3, group1DataLen: 36, group2Blocks: 2, group2DataLen: 37, alignmentCenters: [6, 26, 46] },
  { version: 10, size: 57, dataCodewords: 216, ecPerBlock: 26, group1Blocks: 4, group1DataLen: 43, group2Blocks: 1, group2DataLen: 44, alignmentCenters: [6, 28, 50] },
  { version: 11, size: 61, dataCodewords: 254, ecPerBlock: 30, group1Blocks: 1, group1DataLen: 50, group2Blocks: 4, group2DataLen: 51, alignmentCenters: [6, 30, 54] },
  { version: 12, size: 65, dataCodewords: 290, ecPerBlock: 22, group1Blocks: 6, group1DataLen: 36, group2Blocks: 2, group2DataLen: 37, alignmentCenters: [6, 32, 58] },
  { version: 13, size: 69, dataCodewords: 334, ecPerBlock: 22, group1Blocks: 8, group1DataLen: 37, group2Blocks: 1, group2DataLen: 38, alignmentCenters: [6, 34, 62] },
  { version: 14, size: 73, dataCodewords: 365, ecPerBlock: 24, group1Blocks: 4, group1DataLen: 40, group2Blocks: 5, group2DataLen: 41, alignmentCenters: [6, 26, 46, 66] },
  { version: 15, size: 77, dataCodewords: 415, ecPerBlock: 24, group1Blocks: 5, group1DataLen: 41, group2Blocks: 5, group2DataLen: 42, alignmentCenters: [6, 26, 48, 70] }
]

export interface QrMatrixResult {
  version: number
  size: number
  mask: number
  modules: boolean[][]
}

export interface QrSvgOptions {
  quietZone?: number
  darkColor?: string
  lightColor?: string
  pixelSize?: number
}

function gfMul(a: number, b: number): number {
  let x = a
  let y = b
  let acc = 0
  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) acc ^= x
    const carry = (x & 0x80) !== 0
    x = (x << 1) & 0xff
    if (carry) x ^= 0x1d
    y >>>= 1
  }
  return acc
}

function rsGeneratorPoly(degree: number): Uint8Array {
  const result = new Uint8Array(degree)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root)
      if (j + 1 < degree) result[j] ^= result[j + 1]
    }
    root = gfMul(root, 0x02)
  }
  return result
}

function rsComputeRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j], factor)
    }
  }
  return rem
}

function selectVersion(byteLen: number, maxVersion = 10): QrVersionSpec {
  const limit = Math.max(1, Math.min(15, Math.floor(maxVersion)))
  let maxSpec = VERSION_SPECS_M[0]!
  for (const spec of VERSION_SPECS_M) {
    if (spec.version > limit) break
    maxSpec = spec
    const countBits = spec.version <= 9 ? 8 : 16
    const requiredBits = 4 + countBits + byteLen * 8
    if (requiredBits <= spec.dataCodewords * 8) {
      return spec
    }
  }
  const maxCountBits = maxSpec.version <= 9 ? 8 : 16
  const maxBytes = Math.floor((maxSpec.dataCodewords * 8 - 4 - maxCountBits) / 8)
  throw new Error(`QR 载荷过长（${byteLen} 字节），超出 Version ${maxSpec.version} ECC-M 容量上限（${maxBytes} 字节）`)
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1)
    }
  }

  // Byte mode indicator (0100)
  pushBits(0b0100, 4)
  // Character count indicator (8 bits for V1-9, 16 bits for V10)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8)
  }

  const totalBits = spec.dataCodewords * 8
  const terminatorLen = Math.min(4, totalBits - bits.length)
  pushBits(0, terminatorLen)

  while (bits.length % 8 !== 0) {
    bits.push(0)
  }

  const out = new Uint8Array(spec.dataCodewords)
  let outIdx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i + j]
    }
    out[outIdx++] = b
  }

  let padToggle = 0
  while (outIdx < spec.dataCodewords) {
    out[outIdx++] = padToggle === 0 ? 0xec : 0x11
    padToggle ^= 1
  }
  return out
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0

  for (let i = 0; i < spec.group1Blocks; i++) {
    const slice = dataCodewords.subarray(offset, offset + spec.group1DataLen)
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock))
    offset += spec.group1DataLen
  }
  for (let i = 0; i < spec.group2Blocks; i++) {
    const slice = dataCodewords.subarray(offset, offset + spec.group2DataLen)
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock))
    offset += spec.group2DataLen
  }

  const maxDataLen = Math.max(spec.group1DataLen, spec.group2DataLen)
  const totalBlocks = spec.group1Blocks + spec.group2Blocks
  const interleaved = new Uint8Array(spec.dataCodewords + totalBlocks * spec.ecPerBlock)
  let pos = 0

  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved[pos++] = block[i]
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved[pos++] = ec[i]
    }
  }

  return interleaved
}

function createGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false))
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  r: number,
  c: number,
  dark: boolean
): void {
  modules[r][c] = dark
  isFunction[r][c] = true
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  topRow: number,
  leftCol: number
): void {
  const size = modules.length
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = topRow + dr
      const c = leftCol + dc
      if (r < 0 || r >= size || c < 0 || c >= size) continue
      const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
      const dark = dist !== 2 && dist !== 4
      setFunctionModule(modules, isFunction, r, c, dark)
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number
): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc))
      setFunctionModule(modules, isFunction, centerRow + dr, centerCol + dc, dist !== 1)
    }
  }
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  mask: number
): void {
  const size = modules.length
  // ECC-M indicator = 00
  const data = (0b00 << 3) | (mask & 0b111)
  let rem = data
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537)
  }
  const bits = ((data << 10) | rem) ^ 0x5412

  // First copy around top-left finder
  for (let i = 0; i <= 5; i++) {
    setFunctionModule(modules, isFunction, 8, i, ((bits >>> (14 - i)) & 1) !== 0)
  }
  setFunctionModule(modules, isFunction, 8, 7, ((bits >>> 8) & 1) !== 0)
  setFunctionModule(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0)
  setFunctionModule(modules, isFunction, 7, 8, ((bits >>> 6) & 1) !== 0)
  for (let i = 9; i < 15; i++) {
    setFunctionModule(modules, isFunction, 14 - i, 8, ((bits >>> (14 - i)) & 1) !== 0)
  }

  // Second copy split between bottom-left and top-right
  for (let i = 0; i < 7; i++) {
    setFunctionModule(modules, isFunction, size - 1 - i, 8, ((bits >>> (14 - i)) & 1) !== 0)
  }
  setFunctionModule(modules, isFunction, size - 8, 8, true) // fixed dark module
  for (let i = 0; i < 8; i++) {
    setFunctionModule(modules, isFunction, 8, size - 8 + i, ((bits >>> (7 - i)) & 1) !== 0)
  }
}

function drawVersionBits(
  modules: boolean[][],
  isFunction: boolean[][],
  version: number
): void {
  if (version < 7) return
  const size = modules.length
  let rem = version
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ (((rem >>> 11) & 1) * 0x1f25)
  }
  const bits = (version << 12) | rem

  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) !== 0
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    setFunctionModule(modules, isFunction, a, b, dark)
    setFunctionModule(modules, isFunction, b, a, dark)
  }
}

function drawFunctionPatterns(
  modules: boolean[][],
  isFunction: boolean[][],
  spec: QrVersionSpec
): void {
  const size = spec.size

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunctionModule(modules, isFunction, 6, i, i % 2 === 0)
    setFunctionModule(modules, isFunction, i, 6, i % 2 === 0)
  }

  // 3 Finder patterns + separators
  drawFinderPattern(modules, isFunction, 0, 0)
  drawFinderPattern(modules, isFunction, 0, size - 7)
  drawFinderPattern(modules, isFunction, size - 7, 0)

  // Alignment patterns
  const centers = spec.alignmentCenters
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const isTopLeft = i === 0 && j === 0
      const isTopRight = i === 0 && j === centers.length - 1
      const isBottomLeft = i === centers.length - 1 && j === 0
      if (isTopLeft || isTopRight || isBottomLeft) continue
      drawAlignmentPattern(modules, isFunction, centers[i], centers[j])
    }
  }

  // Reserve format & version areas before placing data
  drawFormatBits(modules, isFunction, 0)
  drawVersionBits(modules, isFunction, spec.version)
}

function placeCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array
): void {
  const size = modules.length
  const totalBits = codewords.length * 8
  let bitIndex = 0
  let upward = true

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunction[r][c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0
          bitIndex++
        }
        modules[r][c] = dark
      }
    }
    upward = !upward
  }
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

function applyMask(
  baseModules: boolean[][],
  isFunction: boolean[][],
  mask: number
): boolean[][] {
  const size = baseModules.length
  const out = baseModules.map((row) => [...row])
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && maskPredicate(mask, r, c)) {
        out[r][c] = !out[r][c]
      }
    }
  }
  drawFormatBits(out, isFunction, mask)
  return out
}

function evaluatePenalty(modules: boolean[][]): number {
  const size = modules.length
  let penalty = 0

  // Rule 1: Adjacent runs of 5+ same-colored modules in rows & cols
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0]
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = modules[r][c]
        runLen = 1
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c]
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = modules[r][c]
        runLen = 1
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c]
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPattern = (arr: boolean[], start: number): boolean => {
    const p1 =
      arr[start] &&
      !arr[start + 1] &&
      arr[start + 2] &&
      arr[start + 3] &&
      arr[start + 4] &&
      !arr[start + 5] &&
      arr[start + 6] &&
      !arr[start + 7] &&
      !arr[start + 8] &&
      !arr[start + 9] &&
      !arr[start + 10]
    const p2 =
      !arr[start] &&
      !arr[start + 1] &&
      !arr[start + 2] &&
      !arr[start + 3] &&
      arr[start + 4] &&
      !arr[start + 5] &&
      arr[start + 6] &&
      arr[start + 7] &&
      arr[start + 8] &&
      !arr[start + 9] &&
      arr[start + 10]
    return p1 || p2
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (isPattern(modules[r], c)) penalty += 40
    }
  }
  const colBuf = new Array<boolean>(size)
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c]
    for (let r = 0; r <= size - 11; r++) {
      if (isPattern(colBuf, r)) penalty += 40
    }
  }

  // Rule 4: Balance of dark modules vs 50%
  let darkCount = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++
    }
  }
  const total = size * size
  const deviation = Math.floor(Math.abs(darkCount * 20 - total * 10) / total)
  penalty += deviation * 10

  return penalty
}

export function encodeQrMatrix(text: string, maxVersion = 10): QrMatrixResult {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length, maxVersion)
  const dataCodewords = encodeDataCodewords(bytes, spec)
  const interleaved = interleaveBlocks(dataCodewords, spec)

  const baseModules = createGrid(spec.size)
  const isFunction = createGrid(spec.size)
  drawFunctionPatterns(baseModules, isFunction, spec)
  placeCodewords(baseModules, isFunction, interleaved)

  let bestMask = 0
  let bestPenalty = Number.POSITIVE_INFINITY
  let bestModules = baseModules

  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(baseModules, isFunction, mask)
    const penalty = evaluatePenalty(candidate)
    if (penalty < bestPenalty) {
      bestPenalty = penalty
      bestMask = mask
      bestModules = candidate
    }
  }

  return {
    version: spec.version,
    size: spec.size,
    mask: bestMask,
    modules: bestModules
  }
}

export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const { modules, size } = encodeQrMatrix(text)
  const quiet = Math.max(0, options.quietZone ?? 4)
  const darkColor = options.darkColor ?? '#0f172a'
  const lightColor = options.lightColor ?? '#ffffff'
  const totalModules = size + quiet * 2
  const pixelAttr = options.pixelSize ? ` width="${options.pixelSize}" height="${options.pixelSize}"` : ''

  const parts: string[] = []
  for (let r = 0; r < size; r++) {
    let c = 0
    while (c < size) {
      if (!modules[r][c]) {
        c++
        continue
      }
      const startC = c
      while (c < size && modules[r][c]) c++
      const runLen = c - startC
      parts.push(`M${startC + quiet},${r + quiet}h${runLen}v1h-${runLen}z`)
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalModules} ${totalModules}"${pixelAttr} shape-rendering="crispEdges" role="img" aria-label="Patchbay Pairing QR Code">` +
    `<rect width="${totalModules}" height="${totalModules}" fill="${lightColor}"/>` +
    `<path d="${parts.join('')}" fill="${darkColor}"/>` +
    `</svg>`
  )
}
