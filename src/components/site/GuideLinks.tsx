import Link from 'next/link';
import { guides } from '@/lib/guides';

export function GuideLinks({except}: {except?:string}) {
  return <div className="grid gap-4 sm:grid-cols-2">
    {guides.filter(g=>g.slug!==except).map(g=>
      <Link key={g.slug} prefetch={false} href={'/guides/'+g.slug} className="focus-ring panel block p-6 transition hover:border-gold-300/40">
        <span className="eyebrow text-gold-200">{g.label}</span>
        <span className="mt-3 block font-display text-2xl text-white">{g.title} <span aria-hidden="true" className="text-gold-200">↗</span></span>
        <span className="mt-3 block text-sm leading-6 text-white/65">{g.description}</span>
      </Link>)}
  </div>;
}
