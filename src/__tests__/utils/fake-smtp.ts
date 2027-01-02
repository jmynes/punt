/**
 * A small SMTP server on 127.0.0.1 for tests: it accepts mail, or fails in one
 * chosen way. Nothing leaves the machine.
 */

import { generateKeyPairSync, sign } from 'node:crypto'
import net, { type AddressInfo, type Socket } from 'node:net'
import tls from 'node:tls'

export interface FakeSmtpOptions {
  /** The one password the server accepts; any password when left out */
  password?: string
  /** Accept the connection and never say anything */
  silent?: boolean
  /** Speak TLS from the first byte, with a certificate nobody has signed */
  selfSigned?: boolean
  /** The reply to a command (by its first word), instead of the usual one */
  replies?: Record<string, string>
}

export interface FakeSmtp {
  port: number
  /** The messages accepted so far, as sent (headers and body) */
  messages: string[]
  close: () => Promise<void>
}

/** One DER element: tag, length, content */
function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts)
  const size = content.length
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff]
  return Buffer.concat([Buffer.from([tag, ...length]), content])
}

/** A certificate for CN=localhost signed with its own key, made here so that no key is checked in */
function selfSignedCertificate(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const SEQUENCE = 0x30
  const ecdsaWithSha256 = der(SEQUENCE, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
  const commonName = der(0x06, Buffer.from('550403', 'hex'))
  const name = der(
    SEQUENCE,
    der(0x31, der(SEQUENCE, commonName, der(0x0c, Buffer.from('localhost')))),
  )
  const utcTime = (at: number) =>
    der(0x17, Buffer.from(`${new Date(at).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`))
  const DAY = 86_400_000
  const body = der(
    SEQUENCE,
    der(0x02, Buffer.from([1])),
    ecdsaWithSha256,
    name,
    der(SEQUENCE, utcTime(Date.now() - DAY), utcTime(Date.now() + DAY)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  )
  const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey))
  const cert = der(SEQUENCE, body, ecdsaWithSha256, signature).toString('base64')
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
  }
}

export async function startFakeSmtp(options: FakeSmtpOptions = {}, port = 0): Promise<FakeSmtp> {
  const messages: string[] = []
  const sockets = new Set<Socket>()

  const serve = (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    if (options.silent) return

    const say = (line: string) => socket.write(`${line}\r\n`)
    let buffer = ''
    let inMessage = false
    say('220 fake.example.com ESMTP')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        if (inMessage) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end === -1) return
          messages.push(buffer.slice(0, end))
          buffer = buffer.slice(end + 5)
          inMessage = false
          say('250 2.0.0 queued')
          continue
        }
        const end = buffer.indexOf('\r\n')
        if (end === -1) return
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const command = line.split(' ')[0].toUpperCase()
        const reply = options.replies?.[command]
        if (reply) say(reply)
        else if (command === 'EHLO') say('250-fake.example.com\r\n250 AUTH PLAIN')
        else if (command === 'AUTH') {
          const sent = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8')
          const right = !options.password || sent.split('\0')[2] === options.password
          say(
            right ? '235 2.7.0 ok' : `535 5.7.8 Bad credentials: ${line} (${sent.split('\0')[2]})`,
          )
        } else if (command === 'DATA') {
          inMessage = true
          say('354 go ahead')
        } else if (command === 'QUIT') {
          say('221 bye')
          socket.end()
        } else say('250 2.0.0 ok')
      }
    })
  }

  const server = options.selfSigned
    ? tls.createServer(selfSignedCertificate(), serve)
    : net.createServer(serve)
  server.on('tlsClientError', () => {})
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))

  return {
    port: (server.address() as AddressInfo).port,
    messages,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

/** A port on 127.0.0.1 that nothing listens on */
export async function closedPort(): Promise<number> {
  const server = await startFakeSmtp()
  await server.close()
  return server.port
}
