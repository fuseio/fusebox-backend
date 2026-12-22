import { promises as dns } from 'node:dns'
import { publicWebhookLookup, parseWebhookUrl, UNSAFE_WEBHOOK_DESTINATION, UnsafeWebhookDestinationException, validateWebhookDestination } from './webhook-destination'

describe('webhook destination validation', () => {
  afterEach(() => jest.restoreAllMocks())

  it.each([
    'http://127.0.0.1',
    'http://2130706433',
    'http://0x7f000001',
    'http://169.254.169.254',
    'http://10.2.4.9',
    'http://172.16.0.1',
    'http://192.168.1.1',
    'http://100.100.100.200',
    'http://198.18.0.1',
    'http://224.0.0.1',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
    'http://[fe80::1]',
    'http://[fd00::1]',
    'http://[64:ff9b::a9fe:a9fe]',
    'http://api',
    'http://user:password@example.com',
    'file:///etc/passwd',
    'ftp://example.com'
  ])('rejects unsafe URL %s before establishing a connection', url => {
    expect(() => parseWebhookUrl(url)).toThrow(UnsafeWebhookDestinationException)
  })

  it.each(['https://accounts.solid.xyz/accounts/v1/webhooks/direct-deposit/shared', 'http://8.8.8.8', 'https://[2606:4700:4700::1111]'])('accepts a syntactically valid public URL %s', url => {
    expect(parseWebhookUrl(url).protocol).toMatch(/^https?:$/)
  })

  it('rejects a mixed DNS answer containing a private address when registering a webhook', async () => {
    jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }, { address: '10.2.4.9', family: 4 }] as any)
    await expect(validateWebhookDestination('https://example.com')).rejects.toBeInstanceOf(UnsafeWebhookDestinationException)
  })

  it('checks DNS again when establishing the connection and rejects rebinding', async () => {
    const lookup = jest.spyOn(dns, 'lookup')
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }] as any)
      .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }] as any)
    await validateWebhookDestination('https://example.com')
    const error = await new Promise<Error & { code?: string }>((resolve) => {
      publicWebhookLookup('example.com', { family: 4 }, error => resolve(error))
    })
    expect(error.code).toBe(UNSAFE_WEBHOOK_DESTINATION)
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('returns only the checked public addresses to the socket without resolving again', async () => {
    const addresses = [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]
    const lookup = jest.spyOn(dns, 'lookup').mockResolvedValue(addresses as any)
    const result = await new Promise((resolve, reject) => {
      publicWebhookLookup('example.com', { all: true }, (error, ip) => error ? reject(error) : resolve(ip))
    })
    expect(result).toEqual(addresses)
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('fails closed if DNS resolves only to the cloud metadata address', async () => {
    jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '169.254.169.254', family: 4 }] as any)
    await expect(validateWebhookDestination('http://metadata.google.internal')).rejects.toBeInstanceOf(UnsafeWebhookDestinationException)
  })
})
