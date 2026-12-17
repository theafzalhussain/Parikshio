import type { Question, KeyReviewState } from '../shared/types';
import { GeminiError, modelWaitMs } from './gemini';
import { config } from './config';
import { db, store } from './store';
import { storageReady, persist } from './mongo';
import { regradeQuestion } from './grading';
import { recoverKeys, needsKey } from './keyRecovery';

async function solve(...args:Parameters<typeof recoverKeys>) {
  try {return await recoverKeys(...args);}
  catch(error){
    const wait=modelWaitMs();
    if(!(error instanceof GeminiError) || error.kind!=='busy' || wait>60000) throw error;
    await new Promise(resolve=>setTimeout(resolve,Math.max(1500,wait+250)));
    return recoverKeys(...args);
  }
}

const save = (q:Question) => persist('questions',{...q});
const norm = (s:string) => s.trim().normalize('NFC').replace(/\s+/g,' ');
const fingerprint = (q:Question) => JSON.stringify([q.type,q.prompt,q.options]);
const letter = (n:number) => String.fromCharCode(65+n);
export function currentKey(q:Question) {
  return q.type==='fill' ? q.acceptedAnswers.join('\n') : q.correctOptionIndex==null?'':letter(q.correctOptionIndex);
}
export function writeKey(q:Question, answer:string, state?:KeyReviewState) {
  if(q.type==='fill') q.acceptedAnswers=answer.split('\n').map(a=>a.trim()).filter(Boolean);
  else q.correctOptionIndex=answer ? answer.charCodeAt(0)-65 : null;
  q.keyReview=state;
  save(q);
  regradeQuestion(q);
}
export function undoable(q:Question) {
  return q.keyReview?.status==='auto' && q.keyReview.answer===currentKey(q);
}
export function enqueueReview(rows:Question[],mode:'smart'|'suggest') {
  for (const q of rows) {
    if(!needsKey(q) || q.keyReview?.status==='queued') continue;
    q.keyReview={status:'queued',mode};
    save(q);
  }
  setImmediate(resumeKeyQueue);
}

// One worker on the single API instance. Persisted queued rows survive a restart.
let running=false;
export async function resumeKeyQueue() {
  if(running) return;
  running=true;
  try {
    while(true) {
      const queue=store.questions.filter(q=>q.keyReview?.status==='queued' && needsKey(q));
      if(!queue.length) break;
      if(!storageReady()){setTimeout(resumeKeyQueue,5000).unref();break;}
      const rows=queue.filter(q=>q.createdBy===queue[0].createdBy).slice(0,12);
      const snapshots=rows.map(q=>({q,state:q.keyReview!,key:fingerprint(q)}));
      const valid=(s:typeof snapshots[number])=>db.questionById(s.q.id)===s.q && s.state===s.q.keyReview && needsKey(s.q) && fingerprint(s.q)===s.key;
      try {
        const unique=[...new Map(rows.map(q=>[fingerprint(q),q])).values()];
        const papers=store.papers.filter(p=>p.uploadedBy===rows[0].createdBy);
        const first=await solve(structuredClone(rows),papers);
        const drafts=new Map(first.drafts.map(d=>[d.id,d]));
        // The second pass never sees the first answer. Reverse option order and
        // map the returned letter back to the original option before comparing.
        const test=unique.filter(q=>drafts.get(q.id)?.certain && !q.keyConflict)
          .map(q=>({...q,options:[...q.options].reverse()}));
        const second=test.length ? (await solve(test,[],true)).drafts : [];
        if(!storageReady()) continue;
        for(const s of snapshots) {
          if(!valid(s)) continue;
          const {q,state}=s;
          const d=drafts.get(q.id);
          const peer=unique.find(x=>fingerprint(x)===s.key);
          const v=second.find(x=>x.id===peer?.id);
          const check=v && q.type!=='fill' ? letter(q.options.length-1-(v.answer.charCodeAt(0)-65)) : v?.answer;
          const unsafe=q.keyConflict || (q.type==='fill'
            ? (q.prompt.match(/_{2,}|\.{3,}/g)?.length??0)>1
            : q.options.length<2 || new Set(q.options.map(norm)).size!==q.options.length ||
              q.options.some(o=>!o.trim() || /\b(above|below|both [a-h]|either [a-h])\b/i.test(o)));
          const verified=!!d && !unsafe && (d.source==='paper' ||
            (d.certain && v?.certain && check && norm(check)===norm(d.answer)));
          const result:KeyReviewState={mode:state.mode,status:verified?'verified':'check',
            source:d?.source,answer:d?.answer,reason:q.keyConflict?'Conflicting paper keys. Check the original.':
            !config.gemini.enabled && !d?'AI unavailable. Enter the key manually.':
            verified?d?.reason:'No reliable agreement. Check the original question.'};
          if(verified && d && state.mode==='smart') writeKey(q,d.answer,{...result,status:'auto'});
          else {q.keyReview=result;save(q);}
        }
      } catch {
        for(const s of snapshots) if(valid(s)){
          s.q.keyReview={mode:s.state.mode,status:'failed',reason:'Review interrupted. Retry or enter an answer.'};
          save(s.q);
        }
      }
    }
  } finally { running=false; }
}
