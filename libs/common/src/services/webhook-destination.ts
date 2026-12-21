import { BadRequestException } from '@nestjs/common'
import { promises as dns } from 'node:dns'
import { BlockList, isIP, LookupFunction } from 'node:net'

export const UNSAFE_WEBHOOK_DESTINATION = 'ERR_UNSAFE_WEBHOOK_DESTINATION'

export class UnsafeWebhookDestinationException extends BadRequestException {
  constructor () {
    super('Webhook destination must resolve to a public HTTP or HTTPS address')
  }
}

// Non-public and special-purpose networks, including cloud metadata and CGNAT.
const blockedIPv4 = new BlockList()
const ipv4Ranges: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['168.63.129.16', 32]
]
for (const [network, prefix] of ipv4Ranges) blockedIPv4.addSubnet(network, prefix, 'ipv4')

// Only global-unicast IPv6 is eligible. Exclude transition and special ranges.
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')
const blockedIPv6 = new BlockList()
const ipv6Ranges: Array<[string, number]> = [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
]
for (const [network, prefix] of ipv6Ranges) blockedIPv6.addSubnet(network, prefix, 'ipv6')

function isPublicAddress (address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !blockedIPv4.check(address, 'ipv4')
  if (family === 6) return globalIPv6.check(address, 'ipv6') && !blockedIPv6.check(address, 'ipv6')
  return false
}

export function parseWebhookUrl (rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new UnsafeWebhookDestinationException()
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new UnsafeWebhookDestinationException()
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(hostname) ? !isPublicAddress(hostname) : !hostname.includes('.')) {
    throw new UnsafeWebhookDestinationException()
  }
  return url
}

async function resolvePublicAddresses (hostname: string) {
  const addresses = await dns.lookup(hostname, { all: true, verbatim: true })
  if (!addresses.length || addresses.some(({ address, family }) => isIP(address) !== family || !isPublicAddress(address))) {
    throw new UnsafeWebhookDestinationException()
  }
  return addresses
}

// The HTTP agent connects to the exact addresses checked here. There is no second
// DNS resolution between validation and connection, which prevents DNS rebinding.
export const publicWebhookLookup: LookupFunction = (hostname, options, callback) => {
  resolvePublicAddresses(hostname).then(addresses => {
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family
    const eligible = addresses.filter(address => !family || address.family === family)
    if (!eligible.length) {
      callback(Object.assign(new Error('No matching webhook address'), { code: 'ENOTFOUND' }), '')
    } else if (options.all) {
      callback(null, eligible)
    } else {
      callback(null, eligible[0].address, eligible[0].family)
    }
  }, error => {
    if (error instanceof UnsafeWebhookDestinationException) {
      callback(Object.assign(new Error(error.message), { code: UNSAFE_WEBHOOK_DESTINATION }), '')
    } else {
      callback(error, '')
    }
  })
}

// Validate new destinations before storing them. Delivery always repeats the
// check at connection time because DNS records can subsequently change.
export async function validateWebhookDestination (rawUrl: string): Promise<void> {
  const url = parseWebhookUrl(rawUrl)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (!isIP(hostname)) {
    try {
      await resolvePublicAddresses(hostname)
    } catch (error) {
      if (error instanceof UnsafeWebhookDestinationException) throw error
      throw new BadRequestException('Webhook hostname could not be resolved')
    }
  }
}
