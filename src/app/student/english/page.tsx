import type { Metadata } from 'next';
import Link from 'next/link';
import { AccessDenied } from '@/components/states/AccessDenied';
import { requireRole } from '@/server/authz';

export const metadata: Metadata = { title: 'English' };

/** IA-1 option A: the English area. E-1 has one tab, Dictionary; Grammar and My words come with E-3 and E-4. */
export default async function EnglishPage() {
  const access = await requireRole('student');
  if (!access.allowed) return <AccessDenied viewerRole={access.viewer.role} />;
  return (
    <div className="mx-auto flex max-w-[760px] flex-col gap-6">
      <nav aria-label="Breadcrumb" className="text-[15px]">
        <ol className="m-0 flex list-none gap-2 p-0">
          <li>
            <Link href="/student">Home</Link> /
          </li>
          <li aria-current="page">English</li>
        </ol>
      </nav>
      <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">English</h1>
      <nav aria-label="English">
        <ul className="m-0 flex list-none gap-2 p-0">
          <li>
            <Link
              href="/student/english/dictionary"
              className="inline-flex min-h-12 items-center rounded-full border-2 border-outline px-5 text-[17px] font-bold"
            >
              Dictionary
            </Link>
          </li>
        </ul>
      </nav>
    </div>
  );
}
