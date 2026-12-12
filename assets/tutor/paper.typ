// From the repository root: typst compile --creation-timestamp 0 assets/tutor/paper.typ assets/package/content/tutor.pdf
// Fonts: Source Serif 4, Source Sans 3, IBM Plex Mono, Noto Sans CJK SC.
// The two PNGs are Shiely et al. (2024), CC BY 4.0; see the credits on p. 7.
#let title = "A Paper About Reading Papers"
#let serif = "Source Serif 4"
#let sans = ("Source Sans 3", "Noto Sans CJK SC")
#let mono = "IBM Plex Mono"
#let ink = rgb("182635")
#let quiet = rgb("485b66")
#let accent = rgb("006761")
#let brick = rgb("aa422b")
#let rule = rgb("b7c4c6")
#let study = "10.1371/journal.pone.0297034"
#let passes = "10.1145/1273445.1273458"
#let rules = "10.1371/journal.pcbi.1008032"
#let license = "https://creativecommons.org/licenses/by/4.0/"
#let source(id, body) = link("https://doi.org/" + id, body)
#let cite(n) = link(<references>, text(font: sans, size: 9.5pt, fill: accent, weight: 600)[\[#n\]])
#let folios = ((<opening>, "摘要"), (<approach>, "读法"), (<order>, "顺序"), (<difficulty>, "难度"), (<sample>, "样本"), (<limits>, "批注"), (<conclusion>, "讨论"))

#set document(title: title, author: "Zotero Neo Tutor", description: "An interactive guide to reading scientific literature. English text with Chinese marginal notes.")
#set text(font: serif, size: 12pt, fill: ink, lang: "en", number-type: "lining")
#set par(justify: true, leading: 0.62em, spacing: 1.18em)
#set block(above: 0pt, below: 0pt)
#set heading(numbering: none, bookmarked: true)
#show heading: set text(font: serif, fill: ink)
#show heading: set block(above: 0pt, below: 0pt)
#show heading: set par(justify: false, leading: 0.4em)
#let hairline(color: rule, thick: 0.55pt) = block(width: 100%, height: thick, fill: color)
#let masthead = context {
  set par(justify: false)
  set text(font: sans, size: 9.2pt, weight: 600, tracking: 0.08em)
  let p = counter(page).get().first()
  [#text(fill: ink)[ZOTERO NEO]#h(7pt)#text(fill: brick)[\/]#h(7pt)#text(fill: brick)[TUTOR]#h(1fr)]
  if p == 1 {
    text(fill: quiet, tracking: 0.06em)[READING GUIDE   /   01]
  } else {
    text(font: serif, style: "italic", weight: "regular", fill: quiet, size: 10pt, tracking: 0pt, title)
  }
  v(7pt)
  hairline(color: ink, thick: 0.8pt)
}
#let folio = context {
  set text(font: sans, size: 8.8pt, lang: "zh", fill: quiet)
  set par(justify: false)
  let here = counter(page).get().first()
  hairline()
  v(8pt)
  for (i, entry) in folios.enumerate() {
    let (dest, name) = entry
    let active = here == i + 1
    link(dest, text(fill: if active { brick } else { quiet }, weight: if active { 700 } else { 400 })[#name])
    h(13pt)
  }
  h(1fr)
  text(font: mono, size: 9pt)[#text(weight: 600, fill: ink)[0#here] / 07]
}
#set page(width: 588pt, height: 724pt, margin: (x: 42pt, top: 62pt, bottom: 57pt),
  header: masthead, footer: folio, header-ascent: 19pt, footer-descent: 18pt)

#let chapter(num, body) = heading(level: 1, text(size: 24pt, weight: 600)[#text(size: 17pt, fill: brick)[#num.] #body])
#let subhead(body) = block(below: 10pt, text(size: 15.5pt, weight: 600, body))
#let pair(main, aside) = grid(columns: (1fr, 149pt), column-gutter: 21pt, main, aside)
#let key(s) = box(baseline: 0.12em, inset: (x: 3.3pt, y: 2.25pt), stroke: 0.55pt + rgb("9cbab6"), radius: 2.4pt, fill: rgb("f3f8f7"), text(font: mono, weight: 600, size: 9.6pt, fill: accent, s))
#let go(dest, text-body) = link(dest, text(fill: accent, weight: 500, text-body))
#let margin(title, body) = block(width: 100%, stroke: (left: 1.2pt + accent), inset: (left: 10pt, y: 1pt))[
  #set text(font: sans, size: 10pt, lang: "zh", fill: rgb("28434a"))
  #set par(justify: false, leading: 0.72em, spacing: 1.28em)
  #text(fill: accent, weight: 700, size: 10.4pt)[#title]
  #v(8pt)
  #body
]
#let gloss(title, body) = block(width: 100%)[
  #set text(font: sans, size: 9.8pt, fill: quiet, lang: "zh")
  #set par(justify: false, leading: 0.72em, spacing: 1.25em)
  #text(weight: 600, fill: brick)[#title]
  #v(6pt)
  #body
]
#let small(body) = block(width: 100%)[
  #set text(font: sans, size: 9.8pt, fill: quiet)
  #set par(justify: false, leading: 0.55em)
  #body
]
#let caption(body) = heading(level: 2, text(size: 11.7pt, weight: 600, body))
#let plate(file, description, caption-text, details) = {
  v(22pt)
  align(center, image("figures/" + file, width: 445pt, alt: description))
  v(17pt)
  caption(caption-text)
  v(5pt)
  small(details)
  v(16pt)
  hairline()
  v(19pt)
}
#let reading-pass(n, name, question, body) = {
  hairline()
  v(15pt)
  grid(columns: (111pt, 1fr), column-gutter: 13pt, [
    #set par(justify: false)
    #text(font: sans, size: 9pt, fill: brick, tracking: 0.07em, weight: 600)[PASS #n]
    #v(5pt)
    #text(size: 13.5pt, weight: 600, name)
  ], [
    #text(size: 12pt, weight: 600, question)
    #v(6pt)
    #body
  ])
  v(17pt)
}
#let reference(n, doi, body) = {
  grid(columns: (19pt, 1fr), [#text(font: sans, fill: accent, weight: 600)[\[#n\]]], [
    #set par(justify: false, leading: 0.54em)
    #set text(size: 10.7pt)
    #body
    #v(3pt)
    #source(doi, text(font: sans, size: 9.5pt, fill: accent)[doi:#doi])
  ])
}

#heading(level: 1, text(size: 32.5pt, weight: 600, tracking: -0.025em, title)) <opening>
#v(15pt)
#block(text(style: "italic", size: 17pt, fill: quiet)[An Interactive Guide to Reading Scientific Literature])
#v(20pt)
#text(font: sans, size: 10.4pt, fill: quiet)[A teaching adaptation of #source(study)[Shiely, Gallagher & Millar (2024)] · English text with Chinese notes]
#v(20pt)
#hairline()
#v(19pt)
#pair[
  #subhead[Abstract]
  Many papers follow a familiar order: Introduction, Methods, Results and Discussion (IMRAD). Do readers follow it too? Shiely and colleagues asked people involved in science and health research to rank the sections of a paper in their usual reading order. Of 152 respondents, 139 completed the ranking. #cite(1)

  We examine what readers report doing after the abstract, which sections they find difficult and what a survey can tell us about one reader’s path through a paper.
][
  #margin[读完摘要，你先看哪里？][
    点一下正文，按 #key("]")，等提示出现。慢慢看，想收起提示可以按 #key("Esc")。

    找到“下一个图”（next figure），按提示里的字母，看看其他读者怎么选。
  ]
]
#v(15pt)
#small[*Keywords*#h(9pt) scientific reading; IMRAD; survey methods; critical appraisal]
#v(25pt)
#chapter(1)[A question of sequence]
#v(17pt)
#pair[
  A colleague sends you a paper with a question: “Could we use this survey in our department?” You might go straight to the methods to see whom the authors invited. If the same colleague asks for the most surprising result, you might start with a graph.

  The question changes which part of the paper deserves a close reading. Carey and colleagues recommend settling on a purpose before beginning. #cite(2) For this survey, a useful starting question is simple: what comes after the abstract?
][
  #gloss[阅读说明][
    练习窗口始终使用默认按键，连续按键依次敲。阅读自己的论文时，以 Neo 快捷键设置为准。页脚也可以跳转。

    练习批注不写入文库。点“重新练习”会清空批注，回到第一页；退出后也不保留。普通论文中的批注照常保存。
  ]
]

#pagebreak()
#chapter(2)[How to approach a paper] <approach>
#v(15pt)
#pair[
  In a literature search, ten minutes may be enough to set a paper aside. Preparing to use its questionnaire is another matter. Keshav describes up to three passes through a paper. After each one, the reader decides whether the next pass is worth the time. #cite(3)
][
  #gloss[先想好要回答的问题][
    假如你想在自己的院系复用这份问卷，光看摘要够吗？读到哪一步，你才有把握作决定？
  ]
]
#v(24pt)
#reading-pass("01", [Overview], [Is the paper relevant?])[
  Read the title, abstract and introduction. Scan the headings and references, then read the conclusion. Try to name the question the authors asked and the contribution they claim.
]
#reading-pass("02", [Evidence], [What supports the main claim?])[
  Examine the figures. Check the units, read the legends and note anything you cannot explain. Follow a result back to the method that produced it. Could you explain that result to a colleague?
]
#reading-pass("03", [Reconstruction], [Could I repeat the reasoning?])[
  Reconstruct the analysis from the authors’ assumptions. In a survey, this might mean working out who counted as a respondent, which answers were excluded and how the percentages were calculated.
]
#hairline()
#v(21pt)
#pair[
  #subhead[A reason to return]
  Suppose a graph reports the order in which people read. Before citing it as evidence about what happens on screen, check how the researchers obtained that order. A questionnaire and a record of page visits answer different questions.
][
  #margin[回到这次调查][
    按 #key("]") 看看有哪些去处。选择下一个图，找出受访者通常先读哪一部分。

    #go(<order>)[查看阅读顺序 ›]
  ]
]

#pagebreak()
#chapter(3)[Reading order] <order>
#plate("reading-order.png", "Seven stacked bars show each section’s reported rank. The abstract was usually first. The introduction was second for 36.0% of respondents and last for 20.9%.", [Figure 1. In what order do people read a paper?], [Each row shows the distribution of ranks for one section (n = 139). Blue at the left means first; dark blue at the right means last. #source(study + ".g001")[Source: Shiely et al. (2024), Fig. 1.]])
#pair[
  #subhead[What comes second?]
  In the survey, 98.6% of respondents placed the abstract first. Agreement fell sharply after that. Only 36.0% put the introduction second, while 20.9% put it last. #cite(1)

  The orange segments show how often readers ranked each section second. The bars summarise the answers for each section separately. To trace one reader’s path, we would need to know which rankings came from the same person.
][
  #margin[你刚刚跳过了什么？][
    从摘要直接跳到这张图？那你刚刚略过了第 2 页，正好是讲怎么读论文的那一页。稍后可以 #go(<approach>)[回去看看]。

    #key("]") 表示下一个，#key("f") 来自 Figure。再按一次 #key("]") #key("f")，看看哪一部分最难读。

    #go(<difficulty>)[查看下一张图 ›]
  ]
]

#pagebreak()
#chapter(4)[Perceived difficulty] <difficulty>
#plate("difficulty.png", "Participants ranked sections from easiest to most difficult. The largest shares of last-place difficulty ranks were for figures and tables (26.3%) and methods (25.6%).", [Figure 2. Which sections did readers find difficult?], [Each respondent ranked seven sections by perceived difficulty (n = 139). Here blue at the left means easiest; dark blue at the right means most difficult. #source(study + ".g002")[Source: Shiely et al. (2024), Fig. 2.]])
#pair[
  #subhead[The same colours, a different question]
  The abstract was easiest for 75.0% of respondents. At the other end of the scale, figures and tables received the largest share of “most difficult” rankings (26.3%), just ahead of methods (25.6%). #cite(1)

  The survey measured perceived difficulty. It did not test whether respondents interpreted a graph correctly. Try Carey and colleagues’ advice here: read the legend and explain what one segment of a bar measures. #cite(2)
][
  #margin[对照着读][
    按 #key("[") #key("f") 回看上一张图，再用 #key("]") #key("f") 回来。两张图最右端的深蓝色各代表什么？

    谁参加了调查？试着找下一张表。Figure 用 #key("f")，那 Table 呢？按 #key("]") 看提示。

    #go(<sample>)[查看样本表 ›]
  ]
]

#pagebreak()
#chapter(5)[Who took part in the survey?] <sample>
#v(17pt)
#pair[
  The authors distributed an online questionnaire through research networks and social media. They invited colleagues in several countries to pass the link on to their contacts. Of the 152 people who responded, 139 completed the questions on reading order. #cite(1)
][
  #gloss[谁收到了问卷？][
    如果通过同事转发问卷，哪些人更容易收到邀请？看看样本的地区分布，再想想这个问题。
  ]
]
#v(22pt)
#caption[Table 1. Respondents by location] <sample-table>
#v(11pt)
#block(width: 100%)[
  #set text(font: sans, size: 11.5pt, number-type: "lining", number-width: "tabular")
  #table(
    columns: (1fr, 132pt, 135pt), align: (left, right, right),
    inset: (x: 10pt, y: 7pt), stroke: none,
    table.hline(stroke: 0.95pt + ink),
    table.header([*Location*], [*Respondents*], [*Reported share*]),
    table.hline(stroke: 0.55pt + rule),
    [Europe], [133], [95.7%],
    [Asia], [4], [2.9%],
    [Australia], [1], [0.7%],
    [Other], [1], [0.7%],
    table.hline(stroke: 0.85pt + ink),
  )
]
#v(8pt)
#small[Location rows only (n = 139). Counts and percentages are as published, here shown in separate columns. #source(study + ".t001")[Source: Shiely et al. (2024), Table 1.]]
#v(24pt)
#pair[
  #subhead[Do the numbers agree?]
  In the results section of the same paper, the authors report that “94.7% reside in Europe.” #cite(1) Both the text and the table describe the respondents included in the analysis.

  Add the four counts. Divide the count for Europe by that total, then round the percentage to one decimal place. Which of the two printed values can you reproduce?
][
  #margin[核对原文][
    引文和表格都来自原论文第 4 页。表格只摘录了地区一项，数字保留原样。

    如果在组会上介绍这项调查，你会引用哪个比例？试着用表里的人数解释你的选择。

    #go(<limits>)[核对计算并练习批注 ›]
  ]
]

#pagebreak()
#chapter(6)[What can the sample tell us?] <limits>
#v(17pt)
#pair[
  Dividing 133 by 139 gives 95.7% to one decimal place. The count supports the table entry. It cannot tell us why the article gives a different percentage in the text.
][
  #gloss[核对结果][
    表内人数相加为 139。正文和表格相差 1 个百分点。现有材料不足以判断差异的成因。
  ]
]
#v(22pt)
#hairline()
#v(17pt)
#pair[
  #subhead[A limit on the claim]
  The authors draw attention to the way they reached potential respondents. In their discussion of the study’s strengths and weaknesses, they write:

  #block(inset: (left: 15pt), above: 12pt, below: 9pt)[
    #set par(justify: false, leading: 0.47em)
    #text(style: "italic", size: 15.4pt)[“Our study likely demonstrates selection bias, given the known research networks through which the survey was distributed …”]
    #v(6pt)
    #small[Shiely et al. (2024), “Strengths and weaknesses” #cite(1)]
  ]
][
  #margin[选中一个词][
    让左侧引文完整显示在屏幕内。点一下正文，按 #key("v")，输入 selection 后面的四字母单词，再按 #key("Enter")。

    看清选中的词，再按 #key("Enter") 打开选区操作，选择高亮。点一下高亮，写下评论。

    按 #key("Esc") 可取消当前操作；若显示“原生输入”，先按 #key("Esc") 再试。
  ]
]
#v(23pt)
#hairline()
#v(18pt)
#pair[
  #subhead[Who might be missing?]
  Only six of the 139 respondents lived outside Europe. People who do not belong to the networks that circulated the questionnaire may also have had fewer chances to participate. Either feature could matter if we applied the findings to another group.

  One way to qualify a claim is to name the population in the sentence. Compare “Researchers skip the introduction” with “In this survey, 64% of respondents did not rank the introduction second.” The latter leaves open whether they read it later.
][
  #gloss[给下次组会留个问题][
    独立想一想：如果想了解本院学生的阅读习惯，我们还得问到哪些人？也可以把想法写进评论。

    #go(<sample>)[回看样本]　#go(<conclusion>)[去组会讨论 ›]
  ]
]

#pagebreak()
#chapter(7)[A question for the journal club] <conclusion>
#v(20pt)
#pair[
  #set par(justify: false, leading: 0.47em)
  #text(size: 17pt, style: "italic")[“Someone said that most readers go straight from the abstract to the figures. Can you bring up the graph they were looking at?”]
][
  #margin[轮到你找图了][
    哪张图能用来回答同事的问题？找到它，指出你会用哪一段数据来支持或反驳这个说法。
  ]
]
#v(22pt)
#pair[
  Which colour would have to cover at least half of one bar for the claim to hold? Can you also tell exactly how many people went from the abstract to the figures?

  The next time you open a paper, try starting with a question from your own work. Find the evidence you would show a colleague, then check the passage that explains how the authors obtained it.
][
  #gloss[需要提示时][
    按 #key("[") 看看怎么往前找图。换到自己的论文，忘了按键就点正文，按 #key(":") 搜“图表”。

    #go(<approach>)[回到三遍阅读法 ›]
  ]
]
#v(22pt)
#hairline()
#v(16pt)
#heading(level: 2, text(size: 16pt, weight: 600)[References]) <references>
#v(12pt)
#reference(1, study)[Shiely F, Gallagher K, Millar SR (2024). How, and why, science and health researchers read scientific (IMRAD) papers. _PLOS ONE_ 19(1): e0297034.]
#v(13pt)
#reference(2, rules)[Carey MA, Steiner KL, Petri WA Jr (2020). Ten simple rules for reading a scientific paper. _PLOS Computational Biology_ 16(7): e1008032.]
#v(13pt)
#reference(3, passes)[Keshav S (2007). How to read a paper. _ACM SIGCOMM Computer Communication Review_ #box[37(3): 83–84.]]
#v(17pt)
#small[*Adaptation and credits.* The plots, survey excerpts and abridged table are from © 2024 Shiely et al. The reading advice draws on © 2020 Carey et al. Both articles are licensed under #link(license)[#box[#text(fill: accent)[CC BY 4.0]]]. This guide reorders the material, rewrites the captions, paraphrases Keshav’s method and adds English commentary and Chinese exercises. No endorsement by the original authors is implied.]
