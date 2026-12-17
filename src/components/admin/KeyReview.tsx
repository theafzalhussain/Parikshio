'use client';

import { useEffect, useState } from 'react';
import { Check, Sparkles } from 'lucide-react';
import type { Question } from '@shared/types';
import { api } from '@/lib/api';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { useToast } from '../ui/Toast';

type Draft = Question["keyReview"];
interface Row { q:Question; draft?:Draft; answer:string; selected:boolean }

export function KeyReview({questions, reload, ai}:{
  questions: Question[]; reload:()=> Promise<unknown>; ai:boolean
}) {
  const {push} = useToast();
  const [rows,setRows] = useState<Row[]>([]);
  const [working,setWorking] = useState(false);
  const [saving,setSaving] = useState(false);

  const [message,setMessage] = useState('');
  const missing = questions.filter(q => q.type === 'fill' ? !q.acceptedAnswers.length :
    (q.type === 'mcq' || q.type === 'truefalse') && q.correctOptionIndex == null);
  const auto=questions.filter(q=>q.keyReview?.status==='auto');
  const pending=missing.filter(q=>q.keyReview?.status==='queued');
  const ready=missing.filter(q=>q.keyReview?.status==='verified');
  const failed=missing.filter(q=>q.keyReview?.status==='failed');
  const check=missing.filter(q=>!['queued','verified'].includes(q.keyReview?.status??''));
  const total=auto.length+missing.length;
  useEffect(()=>{
    if(!pending.length) return;
    const timer=window.setInterval(()=>void reload(),3500);
    return ()=>window.clearInterval(timer);
  },[pending.length,reload]);
  if(!total && !rows.length) return null;
  const chosen = rows.filter(r=>r.selected && r.answer.trim());
  function update(id:string, changes:Partial<Row>) {
    setRows(prev=>prev.map(r=>r.q.id===id ? {...r,...changes} : r));
  }
  function review(items:Question[]) {
    setMessage('');
    setRows(items.map(q=>({q,draft:q.keyReview,answer:q.keyReview?.answer??'',selected:false})));
  }
  async function run(action:string, items:Question[]) {
    if(action==='undo' && !window.confirm('Remove '+items.length+' automatic keys in this view? Their automatic scores will return to pending. Teacher scores stay unchanged.')) return;
    setWorking(true);
    let count=0;
    try {
      for(let i=0;i<items.length;i+=500){
        const batch=items.slice(i,i+500);
        const result=await api<{count:number}>('/questions/key-review',{method:'POST',body:{
          action,ids:batch.map(q=>q.id),expected:Object.fromEntries(batch.map(q=>[q.id,q.keyReview?.answer]))
        }});
        count+=result.count;
      }
      push({kind:'success',title:count+' keys '+(action==='undo'?'removed':action==='approve'?'approved':'queued')});
    } catch(e){push({kind:'error',title:'Review update failed',body:(e as Error).message});}
    finally {await reload();setWorking(false);}
  }
  async function apply() {
    setSaving(true);
    const saved = new Set<string>();
    let failure = '';
    for (const {q,answer} of chosen) {
      try {
        await api('/questions/'+q.id,{method:'PATCH',body:{
          onlyIfUnkeyed:true,expectedPrompt:q.prompt,expectedOptions:q.options,expectedType:q.type,
          ...(q.type==='fill' ? {acceptedAnswers:answer.split('\n').map(a=>a.trim()).filter(Boolean)} :
          {correctOptionIndex:answer.charCodeAt(0)-65})
        }});
        saved.add(q.id);
      } catch (e) { failure = (e as Error).message; }
    }
    await reload();
    setSaving(false);
    if (saved.size) push({kind:'success',title:'Saved '+saved.size+' answer keys',body:'Existing responses were checked again. Teacher scores are preserved.'});
    setRows(failure ? rows.filter(r=>!saved.has(r.q.id)) : []);
    setMessage(failure);

  }
  return <>
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gold-300/25 bg-gold-300/5 p-4">
      <div className="min-w-0 flex-1 basis-60">
        <h3 className="text-sm font-semibold text-gold-200">Answer keys · current view</h3>
        <p role="status" className="mt-1 text-xs leading-5 text-white/75">{auto.length} automatic · {ready.length} ready to approve · {check.length} need review · {pending.length} processing</p>
        {pending.length>0 && <progress aria-label="Key review progress" className="mt-2 h-1.5 w-full accent-amber-300" max={total} value={total-pending.length}/>}
        <p className="mt-1 text-xs leading-5 text-white/60">{pending.length?'Review continues on the server. You can leave this page.':ai?'Smart review saves matching Gemini answers after two checks. Confirm uncertain answers yourself.':'Check original paper keys or enter answers manually. AI suggestions require Gemini.'} Key changes regrade submissions and preserve teacher scores.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!!check.length && !pending.length && <>
          <Button variant="gold" size="sm" disabled={working} onClick={()=>run('smart',check)}><Sparkles className="h-4 w-4"/>AI review all ({check.length})</Button>
          <Button variant="secondary" size="sm" disabled={working} onClick={()=>run('suggest',check)}>Suggest only</Button>
          {!!failed.length && <Button size="sm" variant="outline" disabled={working} onClick={()=>run('retry',failed)}>Retry failed ({failed.length})</Button>}
        </>}
        {!!ready.length && <Button size="sm" variant="primary" disabled={working} onClick={()=>run('approve',ready)}>Approve all verified ({ready.length})</Button>}
        {!!check.length && <Button size="sm" variant="secondary" disabled={working} onClick={()=>review(check)}>Review doubtful ({check.length})</Button>}
        {!!ready.length && <Button size="sm" variant="outline" disabled={working} onClick={()=>review(ready)}>View suggestions</Button>}
        {!!auto.length && !pending.length && <Button size="sm" variant="ghost" disabled={working} onClick={()=>run('undo',auto)}>Undo automatic ({auto.length})</Button>}
      </div>
    </section>
    <Modal open={!!rows.length} onClose={()=>{if (!saving) setRows([])}} title="Review answer keys"
      description="Check every suggestion before approving it. Saving regrades existing responses. Manual scores are preserved."
      footer={<Button variant="gold" disabled={!chosen.length} loading={saving} onClick={apply}><Check className="h-4 w-4"/>Save approved ({chosen.length})</Button>}>
      {message && <p role="status" className="mb-4 text-sm text-amber-300">{message}</p>}
      {rows.map(({q,answer,draft,selected},i)=><fieldset key={q.id} disabled={saving} className="mb-4 min-w-0 rounded-xl border border-white/10 p-4">
        <p className="break-words text-sm font-semibold">{q.sourceIndex ?? i+1}. {q.prompt}</p>
        <p className="my-2 text-xs text-white/60">{q.points} pts · {draft?.source ?? 'Enter manually'} {draft?.reason}</p>
        {q.type==='fill' ? <textarea aria-label="Accepted answers" placeholder="One accepted answer per line" className="w-full rounded-lg border border-white/15 bg-black/30 p-2 text-sm"
          value={answer} onChange={e=>update(q.id,{answer:e.target.value,selected:false})}/> :
          q.options.map((opt,j)=>{const letter=String.fromCharCode(65+j);return <label key={j} className="flex items-start gap-2 py-1 text-sm">
            <input className="mt-1" type="radio" name={q.id} checked={letter===answer} onChange={()=>update(q.id,{answer:letter,selected:false})}/>{letter}. {opt}
          </label>})}
        <label className="mt-3 flex items-center gap-2 text-xs font-semibold text-gold-200"><input type="checkbox" disabled={!answer.trim()} checked={selected}
          onChange={e=>update(q.id,{selected:e.target.checked})}/>Approve answer</label>
      </fieldset>)}
    </Modal>
  </>;
}
