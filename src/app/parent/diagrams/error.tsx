'use client';

import Link from 'next/link';
import { ErrorState } from '@/components/states/States';

/**
 * Shown when the overview could not be read. Nothing was changed: the page only reads. `retry`
 * re-fetches the page (the framework's error-file convention in this version).
 */
export default function OverviewError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <div className="mx-auto flex max-w-[1040px] flex-col gap-6">
      <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">Concept diagrams</h1>
      <ErrorState
        audience="adult"
        message="Your concept diagrams could not be loaded. Nothing was changed."
        action={
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={() => retry()}
              className="min-h-11 rounded-full bg-primary px-5 font-bold text-on-primary"
            >
              Try again
            </button>
            <Link href="/parent" className="font-bold underline">
              Back to Family home
            </Link>
          </div>
        }
      />
    </div>
  );
}
