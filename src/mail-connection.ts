import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { BookingError } from './contracts.ts';

const protocol = z.enum(['smtp', 'imap']);
export type MailProtocol = z.infer<typeof protocol>;
const connectionFields = {
  host: z.string().trim().toLowerCase().pipe(z.hostname().refine(host => host.includes('.'))),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['tls', 'starttls']),
  username: z.string().trim().max(254),
  password: z.string().max(512).optional(),
};
const mailConnection = z.discriminatedUnion('protocol', [
  z.object({ ...connectionFields, protocol: z.literal('smtp'), from: z.email().max(254) }).strict(),
  z.object({ ...connectionFields, protocol: z.literal('imap'), username: connectionFields.username.min(1) }).strict(),
]);
export const mailInput = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(true), connection: mailConnection }).strict(),
  z.object({ enabled: z.literal(false), protocol }).strict(),
]);
export type MailConnection = z.infer<typeof mailConnection>;
export type SmtpConnection = Extract<MailConnection, { protocol: 'smtp' }>;

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]] as const) {
  nonPublic.addSubnet(address, prefix, 'ipv6');
}

async function publicMailAddress(host: string): Promise<string> {
  const addresses = await lookup(host, { all: true });
  // Verify TLS against the hostname and connect only to the checked address.
  const ipv4 = addresses.find(({ address, family }) => family === 4 && !nonPublic.check(address));
  const ipv6 = addresses.find(({ address, family }) => family === 6
    && globalV6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6'));
  const address = ipv4?.address ?? ipv6?.address;
  if (!address) throw new BookingError(400, 'Enter a publicly reachable mail server hostname');
  return address;
}

const timeouts = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 };

export async function smtpTransport(connection: SmtpConnection, managed: boolean) {
  return nodemailer.createTransport({
    host: managed ? await publicMailAddress(connection.host) : connection.host,
    port: connection.port,
    secure: connection.security === 'tls',
    requireTLS: connection.security === 'starttls',
    tls: managed ? { servername: connection.host } : undefined,
    auth: connection.username ? { user: connection.username, pass: connection.password ?? '' } : undefined,
    ...timeouts,
  });
}

export async function verifyMailConnection(connection: MailConnection): Promise<void> {
  if (connection.protocol === 'smtp') {
    const transport = await smtpTransport(connection, true);
    try { await transport.verify(); }
    finally { transport.close(); }
    return;
  }
  const client = new ImapFlow({
    host: await publicMailAddress(connection.host), servername: connection.host, port: connection.port,
    secure: connection.security === 'tls', doSTARTTLS: connection.security === 'starttls',
    auth: { user: connection.username, pass: connection.password! },
    logger: false, disableAutoIdle: true, ...timeouts,
  });
  client.on('error', () => {});
  try { await client.connect(); }
  finally { client.close(); }
}
