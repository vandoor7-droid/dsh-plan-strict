// Loaded only by the disposable host and the Purge integration process.
// Reject outbound TCP before DNS. The host, browser and fake provider use IPv4 loopback.
const net = require('node:net')
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const a = Array.isArray(args[0]) ? args[0] : args
  const options = typeof a[0] === 'object' ? a[0] : { port: a[0], host: a[1] }
  if (!options.path) {
    const host = typeof options.host === 'string' ? options.host : 'localhost'
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      throw new Error('lab blocked non-loopback TCP to ' + host)
    }
  }
  return connect.apply(this, args)
}
