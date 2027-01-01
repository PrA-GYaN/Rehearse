/** Sends 10 made-up visitors to a running shop: `node bench/traffic/send.ts http://127.0.0.1:3000` */
import { sendShopperTraffic } from './shoppers.ts'

const [url] = process.argv.slice(2)
if (!url) throw new Error('missing the address of the shop')
console.log(`Sent ${await sendShopperTraffic(url, { visitors: 10, atOnce: 2 })} requests`)
