import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PublicPage } from '@/components/site/PublicPage';
import { GuideLinks } from '@/components/site/GuideLinks';
import { JsonLd } from '@/components/seo/JsonLd';
import { guides } from '@/lib/guides';
import { pageMeta } from '@/lib/seo';
import { SITE_URL } from '@/lib/site';
type Props={params:Promise<{slug:string}>};
export const dynamicParams=false;
export function generateStaticParams(){return guides.map(({slug})=>({slug}));}
async function guide({params}:Props){
  const {slug}=await params;
  return guides.find(g=>g.slug===slug)??notFound();
}
export async function generateMetadata(props:Props){
  const g=await guide(props);
  return pageMeta('/guides/'+g.slug,g.title,g.description);
}
export default async function Guide(props:Props){
  const g=await guide(props);
  const url=SITE_URL+'/guides/'+g.slug;
  return <PublicPage>
    <JsonLd data={{'@context':'https://schema.org','@graph':[
      {'@type':'WebPage',url,name:g.title,description:g.description,inLanguage:'en-IN',breadcrumb:{'@id':url+'#path'},isPartOf:{'@id':SITE_URL+'/#website'}},
      {'@type':'BreadcrumbList','@id':url+'#path',itemListElement:['Parikshio','Teacher guides',g.title].map((name,i)=>({
        '@type':'ListItem',position:i+1,name,item:[SITE_URL+'/',SITE_URL+'/guides',url][i]
      }))}
    ]}}/>
    <article className="mx-auto max-w-3xl px-5 py-16 sm:px-8">
      <nav aria-label="Breadcrumb" className="mb-10 flex flex-wrap gap-3 text-sm text-gold-200"><Link href="/">Parikshio</Link> / <Link href="/guides">Teacher guides</Link> / <span className="text-white/65">{g.label}</span></nav>
      <h1 className="font-display text-4xl leading-tight sm:text-5xl">{g.title}</h1>
      <p className="my-7 text-lg leading-8 text-white/75">{g.intro}</p>
      <aside className="my-10 rounded-2xl border border-gold-200/20 bg-gold-300/5 p-5 sm:p-7">
        <h2 className="font-display text-2xl text-gold-200">{g.exampleTitle}</h2>
        <p className="my-5 whitespace-pre-line rounded-xl bg-black/25 p-4 leading-7">{g.example}</p>
        <p className="leading-7 text-white/75">{g.check}</p>
      </aside>
      {g.steps.map(([title,text],i)=><section className="mb-8" key={title}>
        <h2 className="mb-2 font-display text-2xl"><span className="mr-3 text-gold-200">0{i+1}</span>{title}</h2>
        <p className="leading-7 text-white/75">{text}</p>
      </section>)}
      <div className="flex flex-wrap items-center gap-6 pt-3">
        <Link href="/login?role=faculty" className="rounded-xl bg-gold-200 px-5 py-3 font-semibold text-ink-950">Faculty sign in</Link>
        <Link href="/contact?topic=onboarding" className="text-gold-200 underline">Request institute access</Link>
      </div>
    </article>
    <section className="mx-auto max-w-5xl px-5 pb-16"><h2 className="mb-6 font-display text-3xl">More teacher guides</h2><GuideLinks except={g.slug}/></section>
  </PublicPage>
}
