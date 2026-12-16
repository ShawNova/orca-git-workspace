export function layoutGraph(commits) {
  const lanes = []
  let nextColor = 0
  return commits.map(commit => {
    let column = lanes.findIndex(lane => lane?.oid === commit.oid)
    const existing = column !== -1
    if (!existing) {
      column = lanes.indexOf(null)
      if (column === -1) column = lanes.length
      lanes[column] = { oid: commit.oid, color: nextColor++ }
    }
    const color = lanes[column].color
    const through = lanes.flatMap((lane, index) => lane && index !== column ? [{ column: index, color: lane.color }] : [])
    lanes[column] = null
    const edges = commit.parents.map((oid, index) => {
      const seen = lanes.findIndex(lane => lane?.oid === oid)
      if (seen !== -1) return { column: seen, color: lanes[seen].color }
      let target = index === 0 ? column : lanes.indexOf(null)
      if (target === -1) target = lanes.length
      const edgeColor = index === 0 ? color : nextColor++
      lanes[target] = { oid, color: edgeColor }
      return { column: target, color: edgeColor }
    })
    const width = lanes.length
    while (lanes.length && lanes.at(-1) === null) lanes.pop()
    return { column, color, existing, through, edges, width }
  })
}

const dark = ['#91a8ff', '#67d4ad', '#f2bc73', '#f990bb', '#6dcadb', '#ca9dff']
const light = ['#3b55bf', '#047655', '#935600', '#ab346c', '#077381', '#7849ac']

export function graphWidth(columns) {
  return columns * 11 + 6
}

export function drawGraph(canvas, row, columns, isHead, height) {
  const scale = window.devicePixelRatio || 1
  const width = graphWidth(columns)
  const middle = height / 2
  const colors = document.documentElement.classList.contains('light') ? light : dark
  const x = column => 8 + column * 11
  canvas.width = width * scale
  canvas.height = height * scale
  canvas.style.width = width + 'px'
  canvas.style.height = height + 'px'
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)
  ctx.lineWidth = 1.55
  const paint = index => colors[index % colors.length]
  function line(from, top, to, bottom, color) {
    ctx.beginPath()
    ctx.strokeStyle = paint(color)
    ctx.moveTo(x(from), top)
    if (from === to) ctx.lineTo(x(to), bottom)
    else ctx.bezierCurveTo(x(from), bottom, x(to), top, x(to), bottom)
    ctx.stroke()
  }
  for (const lane of row.through) line(lane.column, 0, lane.column, height, lane.color)
  if (row.existing) line(row.column, 0, row.column, middle, row.color)
  for (const edge of row.edges) line(row.column, middle, edge.column, height, edge.color)
  ctx.beginPath()
  ctx.fillStyle = paint(row.color)
  ctx.arc(x(row.column), middle, isHead ? 4.3 : 3.1, 0, 2 * Math.PI)
  ctx.fill()
}
