// Layout of a lab report. Pandoc fills in the variables; see tools/reports/build.sh.
#set document(title: "Звіт з ЛР $lab$ — $course$", author: ($for(students)$"$students$",$endfor$))
#set page(paper: "a4", margin: (top: 20mm, right: 10mm, bottom: 20mm, left: 20mm))
#set text(font: "Liberation Serif", size: 14pt, lang: "uk", region: "UA",
  top-edge: 0.8em, bottom-edge: -0.2em)
#set par(justify: true, leading: 10pt, spacing: 10pt)

// ---- title page: no number on it
#{
  set align(center)
  set par(first-line-indent: 0pt, justify: false)
  [МІНІСТЕРСТВО ОСВІТИ І НАУКИ УКРАЇНИ \
   ХАРКІВСЬКИЙ НАЦІОНАЛЬНИЙ УНІВЕРСИТЕТ РАДІОЕЛЕКТРОНІКИ]
$if(faculty)$
  [\ $faculty$]
$endif$
$if(department)$
  [\ $department$]
$endif$
  v(5cm)
  [ЗВІТ \
   з лабораторної роботи № $lab$ \
   з дисципліни „$course$“ \
   на тему „$lab-title$“]
  v(1cm)
  [Тема проєкту: $topic$]
  v(1fr)
  align(right, block(width: 7cm, align(left)[
    Виконав: \
    ст. гр. $group$ \
    $for(students)$$students$$sep$ \ $endfor$
    #v(14pt)
    Перевірив: \
    $teacher$
  ]))
  v(1fr)
  [$city$ #datetime.today().year()]
}
#pagebreak()

// ---- text, in the manner of ДСТУ 3008:2015
#set page(header: align(right, context counter(page).display()))
#set par(first-line-indent: (amount: 1.25cm, all: true))
#set heading(numbering: "1.1")

#show heading: it => {
  set text(size: 14pt, weight: "bold")
  set par(first-line-indent: 0pt, justify: false)
  let number = if it.numbering != none { counter(heading).display(it.numbering) }
  if it.level == 1 {
    block(above: 24pt, below: 18pt, width: 100%,
      align(center, upper([#number #h(0.5em) #it.body])))
  } else {
    block(above: 18pt, below: 12pt, inset: (left: 1.25cm), [#number #h(0.5em) #it.body])
  }
}

#set list(indent: 1.25cm)
#set enum(indent: 1.25cm)

#set figure.caption(separator: [ — ])
#show figure: set block(above: 18pt, below: 18pt, breakable: true)
#show figure.where(kind: image): set figure(supplement: [Рисунок])
#show figure.where(kind: table): set figure(supplement: [Таблиця])
#show figure.where(kind: table): set figure.caption(position: top)
// a short table stays with its caption
#show figure.where(kind: table): set block(breakable: false)
#show figure.caption.where(kind: table): it => align(left, it)
#set table(stroke: 0.5pt, inset: 5pt)
#show table: set text(size: 12pt)
#show table: set par(leading: 4pt, justify: false, first-line-indent: 0pt)

#show raw: set text(font: "Liberation Mono", size: 11pt)
#show raw.where(block: true): it => block(width: 100%, inset: (left: 0.5cm), above: 12pt,
  below: 12pt, {
    set par(leading: 4pt, justify: false, first-line-indent: 0pt)
    it
  })
#show link: set text(fill: rgb("#1a4f8b"))

#let horizontalrule = line(length: 100%)
#import "/reports/charts.typ": chart

$body$

= Додатки
$if(repository)$
// pandoc escapes the slashes of the address, and a Typst string keeps the backslashes
Репозиторій проєкту: #link("$repository$".replace("\\", "")).
$else$
Репозиторій проєкту: локальний, гілка `main`; у віддалений репозиторій ще не опублікований.
$endif$

Коміт, з якого зібрано звіт: `$commit$`. Виміряні числа й кількість тестів у тексті наведено за
станом на коміт `$measured$`.

#block(breakable: false)[
Відтворення на чистій копії репозиторію (потрібні Docker з Compose, Node.js 24 і `make`):

```bash
git checkout $commit$
cp .env.example .env
make verify
make reports LAB=$report-id$
```
]
