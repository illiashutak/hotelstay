// Charts drawn straight from the CSV files of the experiments, without packages.

#let chart(path, y, x: none, x-label: "", y-label: "", limit: none, height: 5cm) = layout(size => {
  let rows = csv(path, row-type: dictionary)
  let ys = rows.map(row => float(row.at(y)))
  let xs = if x == none { range(rows.len()).map(i => i + 1.0) } else {
    rows.map(row => float(row.at(x)))
  }
  // the top of the axis: 1, 2, 2.5 or 5 times a power of ten
  let highest = calc.max(..ys, if limit == none { 0.0 } else { float(limit) })
  let unit = calc.pow(10.0, calc.floor(calc.log(highest)))
  let top = (1, 2, 2.5, 5, 10).map(k => k * unit).find(value => value >= highest)
  let left = 1.6cm
  let head = 0.7cm
  let width = size.width - left
  let level(value) = head + height * (1 - value / top)

  set text(size: 10pt)
  set par(first-line-indent: 0pt, justify: false, leading: 4pt)
  block(width: size.width, height: head + height + 1cm, breakable: false, {
    place(dx: 0pt, dy: 0pt, y-label)
    for k in range(5) {
      let value = top * k / 4
      place(dx: left, dy: level(value), line(length: width, stroke: 0.3pt + gray))
      place(dx: 0pt, dy: level(value) - 0.4em,
        box(width: left - 5pt, align(right, str(calc.round(value, digits: 2)))))
    }
    // under the data: points that sit on the limit stay visible
    if limit != none {
      place(dx: left, dy: level(limit),
        line(length: width, stroke: (paint: rgb("#c0392b"), thickness: 1pt, dash: "dashed")))
    }
    if x == none {
      let step = width / ys.len()
      for (i, value) in ys.enumerate() {
        place(dx: left + step * i + step * 0.15, dy: level(value),
          rect(width: step * 0.7, height: height * value / top, fill: rgb("#2a6f97"),
            stroke: none))
      }
    } else {
      let last = calc.max(..xs)
      for (i, value) in ys.enumerate() {
        place(dx: left + width * xs.at(i) / last - 1.3pt, dy: level(value) - 1.3pt,
          circle(radius: 1.3pt, fill: rgb("#2a6f97"), stroke: none))
      }
    }
    place(dx: left, dy: head + height + 4pt, str(if x == none { 1 } else { 0 }))
    place(dx: left, dy: head + height + 4pt, box(width: width, align(right,
      str(calc.round(calc.max(..xs), digits: 0)))))
    place(dx: left, dy: head + height + 4pt, box(width: width, align(center, x-label)))
  })
})
