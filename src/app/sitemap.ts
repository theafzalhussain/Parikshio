import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';
import { guides } from '@/lib/guides';

export default function sitemap(): MetadataRoute.Sitemap {
  return ['/', '/about', '/contact', '/guides', ...guides.map(g=>'/guides/'+g.slug), '/privacy', '/terms']
    .map(path=>({url:SITE_URL+path}));
}
