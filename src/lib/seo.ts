import { CONTACT_EMAIL, SITE_DESCRIPTION, SITE_NAME, SITE_URL } from '@/lib/site';

/** Search + AI crawlers: intent matches how institutes actually look for this. */
export const SEO_TITLE =
  'Free Online Exam Software for Teachers | Parikshio';

export const SEO_KEYWORDS = [
  'free online exam software',
  'online exam platform for schools',
  'online test for colleges',
  'institute online exam',
  'live exam software India',
  'online assessment platform',
  'conduct online test free',
  'school online exam',
  'college online exam software',
  'coaching institute mock test',
  'auto grading exam software',
  'OCR question paper upload',
  'live quiz for classroom',
  'Google Classroom exam',
  SITE_NAME.toLowerCase()
];

export function pageMeta(path:string,title:string,description:string):import('next').Metadata {
  const full=title+' · '+SITE_NAME;
  return {title,description,alternates:{canonical:path},
    openGraph:{title:full,description,url:path,siteName:SITE_NAME,type:'website',locale:'en_IN'},
    twitter:{title:full,description,card:'summary_large_image'}};
}

export function softwareJsonLd(faqs:{q:string;a:string}[]) {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#org`,
        name: SITE_NAME,
        url: SITE_URL,
        email: CONTACT_EMAIL,
        logo: `${SITE_URL}/brand/parikshio-mark-1024.png`
      },
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        url: SITE_URL,
        name: SITE_NAME,
        description: SITE_DESCRIPTION,
        publisher: { '@id': `${SITE_URL}/#org` },
        inLanguage: 'en-IN'
      },
      {
        '@type': 'SoftwareApplication',
        '@id': `${SITE_URL}/#app`,
        name: SITE_NAME,
        url: SITE_URL,
        applicationCategory: 'EducationalApplication',
        operatingSystem: 'Web',
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'INR'
        },
        description: SITE_DESCRIPTION,
        featureList: [
          'Live push exams',
          'Self-paced question sets',
          'Server-synced timers',
          'Instant auto-grading',
          'AI evaluation for written answers',
          'Paper upload with OCR',
          'Google Classroom sync',
          'Live leaderboard'
        ],
        audience: {
          '@type': 'EducationalAudience',
          educationalRole: 'teacher'
        }
      },
      {
        '@type': 'FAQPage',
        '@id': `${SITE_URL}/#faq`,
        mainEntity: faqs.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a }
        }))
      }
    ]
  };
}
