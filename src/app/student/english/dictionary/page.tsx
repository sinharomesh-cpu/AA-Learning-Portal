import type { Metadata } from 'next';
import Link from 'next/link';
import { AccessDenied } from '@/components/states/AccessDenied';
import { requireRole } from '@/server/authz';
import { dictionaryEnabled } from '@/server/dictionary/lookup';
import { DictionaryClient } from './DictionaryClient';

export const metadata: Metadata = { title: 'Dictionary' };
export const dynamic = 'force-dynamic';

/**
 * E-1 Dictionary (CR-11 FR-034; IA-1 as amended by PO-05): the only Dictionary route. There is no
 * /dictionary/[word] page and no query parameter: a look-up is a POST to this page (Server Action).
 */
export default async function DictionaryPage() {
  const access = await requireRole('student');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  const enabled = dictionaryEnabled();
  return (
    <div className="mx-auto flex max-w-[760px] flex-col gap-6">
      <nav aria-label="Breadcrumb" className="text-[15px]">
        <ol className="m-0 flex list-none gap-2 p-0">
          <li>
            <Link href="/student">Home</Link> /
          </li>
          <li>
            <Link href="/student/english">English</Link> /
          </li>
          <li aria-current="page">Dictionary</li>
        </ol>
      </nav>
      <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">Dictionary</h1>
      {enabled ? (
        <DictionaryClient />
      ) : (
        <p className="m-0 rounded-[20px] border border-dashed border-outline p-5 text-[17px]">
          The dictionary is not ready yet. It will appear here when it is.
        </p>
      )}
      <p className="m-0 text-[13px] text-on-surface-variant">
        Contains data from Open English WordNet, CC BY 4.0. Words you look up are not saved by AA Pro.
      </p>
    </div>
  );
}
