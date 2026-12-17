import { config } from '../server/config';
import { evaluateAnswer, GeminiError } from '../server/gemini';

async function check() {
  if (!config.gemini.enabled) throw new Error('Set GEMINI_API_KEY on the API server and restart.');
  console.log('Automatic evaluation:', config.gemini.autoGrade ? 'on' : 'off');
  const evaluation = await evaluateAnswer({
    type: 'short', topic: 'Computing', prompt: 'What does RAM do?', maxPoints: 2,
    referenceAnswers: ['RAM temporarily holds instructions and data for active applications.'],
    explanation: '', minWords: 0,
    answer: 'RAM is temporary storage used by the computer while running programs.'
  });
  console.log('Gemini responded', evaluation.model, evaluation.score, '/', evaluation.maxPoints);
}
check().catch(err => {
  console.error(err instanceof GeminiError ? err.kind : 'Setup error', err.message);
  process.exitCode = 1;
});
