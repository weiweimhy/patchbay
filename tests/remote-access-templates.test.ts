import { describe, expect, it } from 'vitest'
import {
  buildCaddyHttpsTemplate,
  buildEasyTierDualTemplate,
  buildSshForwardTemplate
} from '@renderer/utils/remoteAccessTemplates'

describe('remoteAccessTemplates (R1.4)', () => {
  it('builds SSH LocalForward CLI/config templates and flags browser Origin hint when ports differ', () => {
    const samePort = buildSshForwardTemplate({
      sshHostAlias: 'home-pc\nmalicious',
      localPort: 39281,
      remoteGatewayPort: 39281
    })
    expect(samePort.cliCommand).toBe('ssh -N -L 127.0.0.1:39281:127.0.0.1:39281 home-pcmalicious')
    expect(samePort.cliCommand).not.toContain('\n')
    expect(samePort.connectUrl).toBe('http://127.0.0.1:39281')
    expect(samePort.browserOriginHint).toBeNull()
    expect(samePort.portReuseWarning).toContain('同一')

    const diffPort = buildSshForwardTemplate({
      sshHostAlias: 'work-jump',
      localPort: 39291,
      remoteGatewayPort: 39281,
      remoteBindHost: '10.77.50.30'
    })
    expect(diffPort.cliCommand).toBe('ssh -N -L 127.0.0.1:39291:10.77.50.30:39281 work-jump')
    expect(diffPort.sshConfigSnippet).toContain('LocalForward 127.0.0.1:39291 10.77.50.30:39281')
    expect(diffPort.browserOriginHint).toContain('http://127.0.0.1:39291')
  })

  it('builds Caddy HTTPS reverse proxy template with flush_interval -1 and no credentials', () => {
    const tpl = buildCaddyHttpsTemplate({
      domain: 'https://pb.example.com:28443/subpath',
      httpsPort: 28443,
      gatewayPort: 39281
    })
    expect(tpl.publicBaseUrl).toBe('https://pb.example.com:28443')
    expect(tpl.caddyfileSnippet).toContain('https://pb.example.com:28443')
    expect(tpl.caddyfileSnippet).toContain('reverse_proxy 127.0.0.1:39281')
    expect(tpl.caddyfileSnippet).toContain('flush_interval -1')
    expect(tpl.securityNote).toContain('不自动等同于零信任私网')

    const defaultPort = buildCaddyHttpsTemplate({
      domain: 'pb.example.com',
      httpsPort: 443,
      gatewayPort: 39281
    })
    expect(defaultPort.publicBaseUrl).toBe('https://pb.example.com')
  })

  it('builds EasyTier dual-side template avoiding LAN TLS 39282 and marking placeholder IPs', () => {
    const tpl = buildEasyTierDualTemplate({
      hostVirtualIp: '10.144.144.1',
      bridgePort: 39283,
      localForwardPort: 39291,
      gatewayPort: 39281
    })
    expect(tpl.hostCaddyBridgeSnippet).toContain('http://:39283')
    expect(tpl.hostCaddyBridgeSnippet).toContain('bind 10.144.144.1')
    expect(tpl.hostCaddyBridgeSnippet).toContain('remote_ip 10.144.144.0/24')
    expect(tpl.clientForwardCommand).toContain('tcp://127.0.0.1:39291/10.144.144.1:39283')
    expect(tpl.clientForwardCommand).not.toContain('<')
    expect(tpl.clientConnectUrl).toBe('http://127.0.0.1:39291')
    expect(tpl.browserOriginHint).toContain('http://127.0.0.1:39291')
    expect(tpl.exampleIpNotice).toContain('占位示例')
  })

  it('strips shell metacharacters, leading option dashes, and brackets bare IPv6 hosts', () => {
    const injected = buildSshForwardTemplate({
      sshHostAlias: '-oProxyCommand=calc;whoami',
      localPort: 39281,
      remoteGatewayPort: 39281,
      remoteBindHost: '::1'
    })
    expect(injected.cliCommand).not.toContain(';')
    expect(injected.cliCommand).not.toMatch(/\s-oProxyCommand/)
    expect(injected.cliCommand).toContain('127.0.0.1:39281:[::1]:39281')
  })
})
