'use client';
import { ListTree, Table2 } from 'lucide-react';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ExploreTab } from '@/constants/explore';

const trigger =
  'h-7 flex-none cursor-pointer gap-1.5 rounded-md px-3 text-[13px] font-semibold text-teal-800 hover:bg-primary/10 focus-visible:ring-primary/40 data-[state=active]:bg-teal-700 data-[state=active]:text-white data-[state=active]:shadow-none';

export function TableViewTabs({ showStatistics }: { showStatistics: boolean }) {
  return (
    <TabsList
      aria-label="Table view"
      className="h-[34px] shrink-0 gap-0.5 bg-primary/10 p-[3px] text-teal-900"
    >
      <TabsTrigger value={ExploreTab.PREVIEW} data-testid="preview-tab" className={trigger}>
        <Table2 className="size-3.5" />
        Data
      </TabsTrigger>
      {showStatistics && (
        <TabsTrigger value={ExploreTab.STATISTICS} data-testid="statistics-tab" className={trigger}>
          <ListTree className="size-4" />
          Data statistics
        </TabsTrigger>
      )}
    </TabsList>
  );
}
