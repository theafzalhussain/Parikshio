import assert from 'node:assert/strict';
import {parseQuestionPaper} from '../server/extract';
import {answerKeyStatus, gradeAnswer} from '../shared/grade';
const meta = {id:'test', topic:'Test', difficulty:'easy' as const, createdBy:'test', createdAt:1};

const paper = `1. Which of the following is NOT a personalization option? [1]
A) Wallpaper B) Theme C) Screen saver D) Formatting the hard disk
2. The background picture shown on the computer desktop is called _______. [2]
3. Screen resolution can be changed from the Display settings. (True/False) [0.5]`;
for (const input of [
  paper + '\nAnswer Key:\n1-D, 2-Wallpaper, 3-True',
  paper + '\nAnswer key:\nQ No. | 1 | 2 | 3\nAnswer | D | Wallpaper | True',
  paper + '\nAnswer Key\n1. (D)\n2. Wallpaper\n3. True',
  paper.replace('disk','disk Correct answer: (D)').replace('[2]','[2] Ans: Wallpaper').replace('[0.5]','[0.5] Ans: True')
]) {
  const qs = parseQuestionPaper(input).questions;
  assert.deepEqual(qs.map(q => q.type), ['mcq','fill','truefalse']);
  assert.deepEqual(qs.map(q => q.points), [1,2,0.5]);
  assert.equal(qs[0].correctOptionIndex, 3);
  assert.equal(qs[2].correctOptionIndex, 0);
  assert.equal(gradeAnswer({...meta,...qs[1]}, 'wallpaper').awarded, 2);
  assert.equal(gradeAnswer({...meta,...qs[1]}, 'keyboard').awarded, 0);
}
const blank = parseQuestionPaper(paper).questions[1];
assert.equal(answerKeyStatus(blank,true),'manual');
assert.equal(answerKeyStatus(blank,false),'manual');
assert.equal(gradeAnswer({...meta,...blank},'wallpaper').grade,'pending');
const shortcut = parseQuestionPaper('1. Write the shortcut keys for: (a) Cut (b) Paste (c) Save (d) Select All (e) Add Window (f) Switch Window[2] (g) Rename Files/Folder (h) Screen Shot.').questions;
assert.equal(shortcut.length,1);
assert.equal(shortcut[0].points,2);
assert.match(shortcut[0].prompt,/Rename Files/);
assert.doesNotMatch(shortcut[0].prompt,/\[2\]/);
const tick = paper.replace('disk','disk ✓');
assert.equal(parseQuestionPaper(tick).questions[0].correctOptionIndex,3);
assert.equal(parseQuestionPaper(tick+'\nAnswer Key:\n1-A').questions[0].correctOptionIndex,null);
console.log('Paper extraction and grading checks passed.');
