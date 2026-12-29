import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TunnelProbeService, type TunnelCommandRunner } from '@core/gateway/TunnelProbeService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { encodeQrMatrix, renderQrSvg } from '@renderer/utils/qrSvg'

const port = 45678
const online = { BackendState: 'Running', Self: { DNSName: 'host.ts.net.', Online: true } }

function commands(outputs: Record<string, string>) {
  return vi.fn<TunnelCommandRunner>(async (name, args) => {
    const stdout = outputs[[name, ...args].join(' ')]
    if (stdout === undefined) throw new Error('Executable or subcommand unavailable')
    return { stdout, stderr: '', exitCode: 0 }
  })
}

describe('TunnelProbeService', () => {
  it('selects the verified root HTTPS Serve mount rather than another port, machine, or subpath', async () => {
    const runner = commands({
      'tailscale version': '1.78.3\n  tailscale commit: test',
      'tailscale status --json': JSON.stringify(online),
      'tailscale serve status --json': JSON.stringify({ TCP: { 80: { HTTP: true }, 8443: { HTTPS: true } }, Web: {
        'other.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } },
        'host.ts.net:80': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } },
        'host.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
        'host.ts.net:8443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } }
      } }),
      'caddy version': 'v2.10.0 h1:abc123',
      'easytier-cli --version': 'easytier-cli 2.2.4-abc123',
      'easytier-cli -o json peer': JSON.stringify([
        { ipv4: '10.144.144.1/24', hostname: 'home-pc', cost: 'Local' },
        { ipv4: '10.144.144.2/24', hostname: 'company-pc', cost: 'p2p', tunnel_proto: 'udp' }
      ]),
      'cloudflared --version': 'cloudflared version 2026.4.1 (built 2026-04-01)',
      'frpc --version': '0.61.2'
    })
    const healthOk = vi.fn(async () => true)
    const result = await new TunnelProbeService(runner, healthOk).probeAll(port, { expectedHostEpochId: 'ep-1' })
    expect(healthOk).toHaveBeenCalledWith('https://host.ts.net:8443', 'ep-1', expect.any(AbortSignal))
    expect(result).toMatchObject({
      gatewayPort: port, recommendedProvider: 'tailscale', suggestedPublicUrl: 'https://host.ts.net:8443',
      providers: [
        { id: 'tailscale', recommended: true, status: 'connected', stage: 'verified', exposure: 'private-tailnet',
          verified: true, available: true, running: true,
          publicUrl: 'https://host.ts.net:8443', version: '1.78.3', suggestedCommand: `tailscale serve --bg http://127.0.0.1:${port}` },
        { id: 'caddy', status: 'installed', stage: 'installed', exposure: 'self-hosted-https',
          verified: false, available: true, running: false,
          publicUrl: null, version: '2.10.0', suggestedCommand: `caddy reverse-proxy --from https://<你的域名>:28443 --to http://127.0.0.1:${port}` },
        { id: 'easytier', status: 'connected', stage: 'forwarding', exposure: 'private-p2p',
          verified: false, available: true, running: true,
          publicUrl: null, version: '2.2.4-abc123', suggestedCommand: `easytier-core --port-forward tcp://127.0.0.1:${port}/10.144.144.1:39283` },
        { id: 'cloudflared', status: 'installed', stage: 'installed', exposure: 'temporary-public',
          verified: false, available: true, running: false,
          publicUrl: null, version: '2026.4.1', suggestedCommand: `cloudflared tunnel --url http://127.0.0.1:${port}` },
        { id: 'frp', status: 'installed', stage: 'installed', exposure: 'custom',
          verified: false, available: true, running: false, publicUrl: null,
          version: '0.61.2', suggestedCommand: `frpc http --local-ip 127.0.0.1 --local-port ${port}` }
      ]
    })
    expect(result.providers[2]?.message).toContain('10.144.144.1/24')
    expect(result.providers[2]?.message).toContain('P2P 直连 1 个对端')
    expect(runner.mock.calls.filter(([name]) => name === 'frpc').map(([, args]) => args)).toEqual([['-v'], ['--version']])
  })

  it('probes EasyTier table fallback and falls back to easytier-core when cli is absent', async () => {
    const tableOutput = [
      '┌─────────────────┬────────────┬───────┬────────┐',
      '│ ipv4            │ hostname   │ cost  │ tunnel │',
      '├─────────────────┼────────────┼───────┼────────┤',
      '│ 10.144.144.1/24 │ home-pc    │ Local │        │',
      '│ 10.144.144.2/24 │ company-pc │ p2p   │ udp    │',
      '│ 10.144.144.3/24 │ laptop     │ relay │ tcp    │',
      '└─────────────────┴────────────┴───────┴────────┘'
    ].join('\n')
    const tableProbe = new TunnelProbeService(commands({
      'easytier-cli --version': 'easytier-cli 2.2.4',
      'easytier-cli peer': tableOutput
    }))
    const tableResult = await tableProbe.probeEasyTier(port)
    expect(tableResult).toMatchObject({
      id: 'easytier',
      status: 'connected',
      stage: 'forwarding',
      running: true,
      publicUrl: null,
      version: '2.2.4'
    })
    expect(tableResult.message).toContain('10.144.144.1/24')
    expect(tableResult.message).toContain('P2P 直连 1 个对端')
    expect(tableResult.message).toContain('中继 1 个对端')

    const coreOnlyProbe = new TunnelProbeService(commands({
      'easytier-core --version': 'easytier-core 2.2.4'
    }))
    await expect(coreOnlyProbe.probeEasyTier(port)).resolves.toMatchObject({
      id: 'easytier',
      status: 'installed',
      stage: 'installed',
      running: false,
      available: true,
      executablePath: 'easytier-core',
      version: '2.2.4'
    })
  })

  it('does not treat subpath-only Serve mounts as valid root publicUrl', async () => {
    const runner = commands({
      'tailscale version': '1.78.3',
      'tailscale status --json': JSON.stringify(online),
      'tailscale serve status --json': JSON.stringify({
        TCP: { 8443: { HTTPS: true } },
        Web: { 'host.ts.net:8443': { Handlers: { '/patchbay': { Proxy: `http://127.0.0.1:${port}` } } } }
      })
    })
    const result = await new TunnelProbeService(runner, async () => true).probeAll(port)
    expect(result.suggestedPublicUrl).toBeNull()
    expect(result.providers[0]).toMatchObject({
      stage: 'authenticated',
      verified: false,
      publicUrl: null,
      detectedDnsUrl: 'https://host.ts.net'
    })
    expect(result.providers[0]?.message).toContain('/patchbay')
  })

  it('surfaces non-destructive staleRouteHint when Tailscale Serve points to another local loopback port', async () => {
    const runner = commands({
      'tailscale version': '1.78.3',
      'tailscale status --json': JSON.stringify(online),
      'tailscale serve status --json': JSON.stringify({
        TCP: { 443: { HTTPS: true } },
        Web: { 'host.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:39281' } } } }
      })
    })
    const result = await new TunnelProbeService(runner, async () => true).probeTailscale(port)
    expect(result).toMatchObject({
      stage: 'authenticated',
      verified: false,
      publicUrl: null
    })
    expect(result.staleRouteHint).toContain('127.0.0.1:39281')
    expect(result.staleRouteHint).toContain(`tailscale serve --https=443 off`)
  })

  it('does not flag external non-loopback proxy routes as stale loopback routes', async () => {
    const runner = commands({
      'tailscale version': '1.78.3',
      'tailscale status --json': JSON.stringify(online),
      'tailscale serve status --json': JSON.stringify({
        TCP: { 443: { HTTPS: true } },
        Web: { 'host.ts.net:443': { Handlers: { '/': { Proxy: 'http://10.0.0.5:8080' } } } }
      })
    })
    const result = await new TunnelProbeService(runner, async () => true).probeTailscale(port)
    expect(result.staleRouteHint).toBeNull()
  })

  it('does not fall back to the DNS name when Serve is unavailable', async () => {
    const probe = new TunnelProbeService(commands({ 'tailscale version': '1.78.3', 'tailscale status --json': JSON.stringify(online) }))
    await expect(probe.probeTailscale(port)).resolves.toMatchObject({
      running: true,
      status: 'installed',
      stage: 'authenticated',
      verified: false,
      publicUrl: null,
      detectedDnsUrl: 'https://host.ts.net'
    })
  })

  it.each(['not json', JSON.stringify({ BackendState: 'NeedsLogin' }),
    JSON.stringify({ ...online, Self: { DNSName: 'bad/name' } })])('degrades unusable status to installed (%s)', async status => {
    const runner = commands({ 'tailscale version': '1.78.3', 'tailscale status --json': status })
    await expect(new TunnelProbeService(runner).probeTailscale(port)).resolves.toMatchObject({
      status: 'installed', running: false, available: true, publicUrl: null
    })
    expect(runner).toHaveBeenCalledTimes(2)
  })

  it('keeps all missing providers in the report on spawn errors and nonzero exits', async () => {
    const runner = commands({})
    runner.mockResolvedValueOnce({ stdout: '', stderr: 'not found', exitCode: 1 })
    const result = await new TunnelProbeService(runner).probeAll(port)
    expect(result.suggestedPublicUrl).toBeNull()
    expect(result.providers.map(p => p.id)).toEqual(['tailscale', 'caddy', 'easytier', 'cloudflared', 'frp'])
    for (const p of result.providers) expect(p).toMatchObject({
      status: 'not-installed', available: false, running: false, version: null, executablePath: null, publicUrl: null
    })
  })

  it('probes the configured port while stopped and the actual bound port while running', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-probe-'))
    const service = new TunnelProbeService(commands({}))
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true, tunnelProbeService: service })
    try {
      core.updateSettings({ remoteGateway: { ...core.getSettings().remoteGateway!, port } })
      expect((await core.probeTunnels()).gatewayPort).toBe(port)
      const bound = await core.gateway.start({ port: 0 })
      expect((await core.probeTunnels()).gatewayPort).toBe(bound.port)
    } finally {
      await core.dispose()
      fs.rmSync(dataRoot, { recursive: true, force: true })
    }
  })
})

const pairing = '{"v":1,"baseUrl":"https://host.ts.net","code":"ABCD2345","expiresAt":1796400120000}'
const maximum = '配'.repeat(71) // 213 bytes, not 71 bytes.

describe('pairing QR (byte mode, ECC-M)', () => {
  it.each([['abc', 1], [pairing, 5], [maximum, 10]] as const)('uses the smallest fitting version and preserves the fixed patterns', (text, version) => {
    const qr = encodeQrMatrix(text)
    const { modules, size } = qr
    expect(qr.version).toBe(version)
    expect(size).toBe(17 + 4 * version)
    expect(encodeQrMatrix(text)).toEqual(qr)
    const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111']
    for (const [r, c] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
      expect(modules.slice(r, r + 7).map(row => row.slice(c, c + 7).map(Number).join(''))).toEqual(finder)
    }
    for (let i = 8; i < size - 8; i++) {
      expect(modules[6][i]).toBe(i % 2 === 0)
      expect(modules[i][6]).toBe(i % 2 === 0)
    }
    expect(modules[size - 8][8]).toBe(true)
  })

  it('encodes the V10 byte count in 16 bits in the interleaved symbol', () => {
    const { modules, size, mask } = encodeQrMatrix(maximum)
    // V10-M has five blocks. Read bytes 0, 5 and 10 from the bottom-right
    // zigzag to recover the first 20 unmasked bits of block zero.
    let header = ''
    for (const byte of [0, 5, 10]) {
      for (let i = byte * 8; i < (byte + 1) * 8; i++) {
        const r = size - 1 - Math.floor(i / 2)
        const c = size - 1 - i % 2
        const product = r * c
        const masks = [(r+c)%2, r%2, c%3, (r+c)%3, (Math.floor(r/2)+Math.floor(c/3))%2,
          product%2 + product%3, (product%2 + product%3)%2, ((r+c)%2 + product%3)%2]
        header += Number(modules[r][c] !== (masks[mask] === 0))
      }
    }
    expect(header.slice(0, 4)).toBe('0100')
    expect(parseInt(header.slice(4, 20), 2)).toBe(213)
    expect(() => encodeQrMatrix(maximum + '!')).toThrow(/214 字节.*213 字节/)
  })

  it.each([4, 7])('renders only matrix modules within a %i-module quiet zone', quietZone => {
    const svg = renderQrSvg('abc', { quietZone })
    const { size, modules } = encodeQrMatrix('abc')
    const total = size + 2 * quietZone
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" [^>]+><rect [^>]+\/><path d="(?:M\d+,\d+h\d+v1h-\d+z)+" fill="#0f172a"\/><\/svg>$/)
    expect(svg).toContain(`viewBox="0 0 ${total} ${total}"`)
    expect(svg).toContain(`<rect width="${total}" height="${total}" fill="#ffffff"/>`)
    const pixels = Array.from({ length: total }, () => Array<boolean>(total).fill(false))
    for (const [, x, y, run, back] of svg.matchAll(/M(\d+),(\d+)h(\d+)v1h-(\d+)z/g)) {
      expect(run).toBe(back)
      for (let i = Number(x); i < Number(x) + Number(run); i++) pixels[Number(y)][i] = true
    }
    expect(pixels).toEqual(Array.from({ length: total }, (_, r) =>
      Array.from({ length: total }, (_, c) => modules[r - quietZone]?.[c - quietZone] ?? false)))
  })
})
