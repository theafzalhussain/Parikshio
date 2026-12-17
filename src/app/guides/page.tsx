import { PublicPage } from '@/components/site/PublicPage';
import { GuideLinks } from '@/components/site/GuideLinks';
import { pageMeta } from '@/lib/seo';
import Link from 'next/link';
export const metadata=pageMeta('/guides','Online exam guides for teachers','Plan your first online exam with worked examples for importing papers, generating questions, running a live quiz and checking grades.');
export default function Guides(){
  return <PublicPage><div className="mx-auto max-w-5xl px-5 py-16 sm:px-8">
    <Link href="/" className="text-sm text-gold-200">← Parikshio</Link>
    <h1 className="mb-5 mt-8 font-display text-4xl sm:text-6xl">Online exam guides for teachers</h1>
    <p className="mb-10 max-w-2xl leading-7 text-white/70">Already have a printed paper? Start with the import example. If you’re writing a test from scratch, plan the marks first, then choose how to deliver it and check the results.</p>
    <GuideLinks/>
  </div></PublicPage>
}
