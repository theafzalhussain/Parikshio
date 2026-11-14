import type { GenQuestionType } from '@shared/paperGen';
import type { QuestionInput } from '@shared/types';

/**
 * Printable copy of a question paper: a plain black-on-white document in a new
 * tab, sectioned by format, with an optional answer key on its own page. The
 * browser's print dialog also offers "Save as PDF".
 *
 * Every piece of text is escaped, since questions and answers come from the AI
 * (or a teacher's edits) and must never be read as markup.
 */

const SECTION_TITLE: Record<GenQuestionType, string> = {
  mcq: 'Multiple choice questions',
  truefalse: 'State true or false',
  fill: 'Fill in the blanks',
  short: 'Short answer questions',
  long: 'Long answer questions'
};

const ORDER: GenQuestionType[] = ['mcq', 'truefalse', 'fill', 'short', 'long'];

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function marks(n: number): string {
  return `${n} mark${n === 1 ? '' : 's'}`;
}

export interface PrintablePaper {
  title: string;
  topic: string;
  course: string;
  questions: QuestionInput[];
}

export function paperHtml(paper: PrintablePaper, withKey: boolean): string {
  const sections = ORDER.map((type) => ({ type, items: paper.questions.filter((q) => q.type === type) })).filter(
    (s) => s.items.length > 0
  );
  const total = paper.questions.reduce((sum, q) => sum + q.points, 0);
  const minutes = Math.round(paper.questions.reduce((sum, q) => sum + q.timerSeconds, 0) / 60);

  let n = 0;
  const numbered: { n: number; q: QuestionInput }[] = [];
  const body = sections
    .map((section, si) => {
      const each = section.items[0].points;
      const same = section.items.every((q) => q.points === each);
      const sectionMarks = section.items.reduce((sum, q) => sum + q.points, 0);
      const head = `Section ${String.fromCharCode(65 + si)}: ${SECTION_TITLE[section.type]}`;
      const tally = same ? `${section.items.length} × ${each} = ${sectionMarks}` : marks(sectionMarks);
      const items = section.items
        .map((q) => {
          n += 1;
          numbered.push({ n, q });
          // True / False needs no option list: the section heading says what to write.
          const options = q.type === 'mcq' && q.options.length
            ? `<ol class="opts">${q.options.map((o) => `<li>${esc(o)}</li>`).join('')}</ol>`
            : '';
          const lines =
            q.type === 'short' ? '<div class="lines s"></div>' : q.type === 'long' ? '<div class="lines l"></div>' : '';
          return `<li class="q"><div class="qh"><span class="qp">${esc(q.prompt)}</span><span class="qm">[${q.points}]</span></div>${options}${withKey ? '' : lines}</li>`;
        })
        .join('');
      return `<section><h2>${esc(head)} <span class="tally">(${esc(tally)})</span></h2><ol class="qs" start="${n - section.items.length + 1}">${items}</ol></section>`;
    })
    .join('');

  const key = withKey
    ? `<section class="key"><h2>Answer key</h2><ol class="ans">${numbered
        .map(({ n: num, q }) => {
          let answer = '';
          if (q.type === 'mcq' && q.correctOptionIndex !== null) {
            answer = `(${String.fromCharCode(97 + q.correctOptionIndex)}) ${esc(q.options[q.correctOptionIndex])}`;
          } else if (q.type === 'truefalse' && q.correctOptionIndex !== null) {
            answer = esc(q.options[q.correctOptionIndex] ?? (q.correctOptionIndex === 0 ? 'True' : 'False'));
          } else if (q.type === 'fill') {
            answer = q.acceptedAnswers.map(esc).join(' / ');
          } else if (q.type === 'short') {
            answer = esc(q.acceptedAnswers.join(' '));
          } else {
            answer = `<ul>${q.acceptedAnswers.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>`;
          }
          const note = q.explanation ? `<p class="note">${esc(q.explanation)}</p>` : '';
          return `<li value="${num}"><div>${answer}</div>${note}</li>`;
        })
        .join('')}</ol></section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(paper.title)}</title>
<style>
  @page { margin: 18mm 16mm; }
  * { box-sizing: border-box; }
  body { font-family: Georgia, 'Times New Roman', serif; color: #111; margin: 0 auto; max-width: 780px; padding: 24px; line-height: 1.45; font-size: 14px; }
  header { text-align: center; border-bottom: 2px solid #111; padding-bottom: 10px; margin-bottom: 14px; }
  h1 { font-size: 21px; margin: 0 0 4px; }
  .sub { margin: 0; font-size: 13px; color: #333; }
  .meta { display: flex; justify-content: space-between; font-size: 13px; margin: 10px 0 4px; font-weight: bold; }
  .instr { font-size: 12.5px; color: #333; margin: 8px 0 16px; padding-left: 18px; }
  h2 { font-size: 15px; margin: 20px 0 8px; padding-bottom: 4px; border-bottom: 1px solid #999; }
  .tally { font-weight: normal; font-size: 13px; color: #444; }
  ol.qs { padding-left: 22px; margin: 0; }
  li.q { margin: 0 0 12px; break-inside: avoid; }
  .qh { display: flex; gap: 12px; justify-content: space-between; }
  .qp { white-space: pre-wrap; }
  .qm { white-space: nowrap; font-size: 12.5px; color: #333; }
  ol.opts { list-style: lower-alpha; display: grid; grid-template-columns: 1fr 1fr; gap: 2px 24px; margin: 6px 0 0; padding-left: 22px; }
  .lines { margin-top: 8px; background-image: repeating-linear-gradient(to bottom, transparent 0 25px, #bbb 25px 26px); }
  .lines.s { height: 78px; }
  .lines.l { height: 208px; }
  .key { break-before: page; }
  ol.ans { padding-left: 22px; }
  ol.ans > li { margin-bottom: 8px; break-inside: avoid; }
  ol.ans ul { margin: 2px 0; padding-left: 18px; }
  .note { margin: 2px 0 0; font-size: 12.5px; color: #444; font-style: italic; }
  footer { margin-top: 24px; text-align: center; font-size: 11px; color: #777; }
  @media print { body { padding: 0; } }
</style>
</head>
<body>
<header>
  <h1>${esc(paper.title)}</h1>
  <p class="sub">${esc(paper.topic)}${paper.course ? ` · ${esc(paper.course)}` : ''}</p>
  <div class="meta"><span>Time: ${minutes} minutes</span><span>Maximum marks: ${total}</span></div>
</header>
${
  withKey
    ? ''
    : `<ol class="instr"><li>All questions are compulsory.</li><li>Marks for each question are shown in brackets.</li><li>Write answers neatly in the space provided.</li></ol>`
}
${body}
${key}
<footer>Prepared with Parikshio</footer>
</body>
</html>`;
}

/** Opens the printable paper in a new tab and starts the print dialog. False when pop-ups are blocked. */
export function printPaper(paper: PrintablePaper, withKey: boolean): boolean {
  const win = window.open('', '_blank');
  if (!win) return false;
  win.document.open();
  win.document.write(paperHtml(paper, withKey));
  win.document.close();
  win.focus();
  // Give the new tab a moment to lay out before the dialog freezes it.
  window.setTimeout(() => win.print(), 300);
  return true;
}
