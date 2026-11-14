import { LoadingState } from '@/components/states/States';

/** Shown while the parent's concept diagram overview is being read. */
export default function Loading() {
  return (
    <div className="mx-auto flex max-w-[1040px] flex-col gap-6">
      <h1 className="m-0 text-headline-lg-mobile lg:text-headline-lg">Concept diagrams</h1>
      <LoadingState rows={5} label="Loading your concept diagrams" />
    </div>
  );
}
