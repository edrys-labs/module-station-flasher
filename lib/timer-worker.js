// Timers for timers.js. A worker's timers keep their pace when the station tab
// is in the background; the page's own are slowed to once a second or less.
const timers = new Map()

onmessage = ({ data }) => {
  if (data.cancel) {
    clearTimeout(timers.get(data.id))
    timers.delete(data.id)
    return
  }
  timers.set(
    data.id,
    setTimeout(() => {
      timers.delete(data.id)
      postMessage(data.id)
    }, data.ms)
  )
}
