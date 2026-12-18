import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import { BookOpen, LayoutGrid, List, Plus, Search, Upload } from "lucide-react";
import { PageHeader, EmptyState, IconButton } from "@/components/PageHeader";
import { BookCover } from "@/components/BookCover";
import { Skeleton } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/store/app";
import { cn, unreadBadgeText } from "@/lib/utils";
import { prefetchCovers } from "@/lib/coverCache";
import { ImportSourceDialog } from "@/components/ImportSourceDialog";
import type { Book } from "@/lib/types";

type ViewMode = "grid" | "list";
type ShelfColumns = "auto" | 3 | 4 | 5;

const COLUMN_OPTIONS: Array<{ value: ShelfColumns; label: string; title: string }> = [
  { value: "auto", label: "自动", title: "按屏幕宽度自动排列（手机 3 列，桌面 4~5 列）" },
  { value: 3, label: "3", title: "每行 3 本" },
  { value: 4, label: "4", title: "每行 4 本" },
  { value: 5, label: "5", title: "每行 5 本" },
];

const GRID_CLASS: Record<string, string> = {
  auto: "grid-cols-3 sm:grid-cols-4 lg:grid-cols-4 xl:grid-cols-5",
  "3": "grid-cols-3",
  "4": "grid-cols-4",
  "5": "grid-cols-5",
};

function readColumns(): ShelfColumns {
  const saved = localStorage.getItem("bookbox:columns");
  if (saved === "3" || saved === "4" || saved === "5") return Number(saved) as 3 | 4 | 5;
  return "auto";
}

export function BookshelfPage() {
  const navigate = useNavigate();
  const books = useAppStore((s) => s.books);
  const booksLoaded = useAppStore((s) => s.booksLoaded);
  const refreshBookshelf = useAppStore((s) => s.refreshBookshelf);
  const refreshSources = useAppStore((s) => s.refreshSources);
  const sources = useAppStore((s) => s.sources);
  const [view, setView] = useState<ViewMode>(() => {
    const saved = localStorage.getItem("bookbox:view");
    return saved === "list" ? "list" : "grid";
  });
  const [columns, setColumns] = useState<ShelfColumns>(readColumns);
  const [importOpen, setImportOpen] = useState(false);

  const dense = columns === 3 || columns === 4 || columns === 5 ? Number(columns) >= 4 : false;

  useEffect(() => {
    void refreshBookshelf();
  }, [refreshBookshelf]);

  // 拿到书架后批量把封面缓存到本地，之后的打开/返回都不再依赖网络
  useEffect(() => {
    if (books.length > 0) prefetchCovers(books.map((b) => b.cover));
  }, [books]);

  const toggleView = () => {
    const next: ViewMode = view === "grid" ? "list" : "grid";
    setView(next);
    localStorage.setItem("bookbox:view", next);
  };

  const changeColumns = (value: ShelfColumns) => {
    setColumns(value);
    localStorage.setItem("bookbox:columns", String(value));
  };

  const hasSources = sources.length > 0;

  return (
    <div className="page-enter">
      <PageHeader
        eyebrow="Library"
        title="书架"
        subtitle={
          booksLoaded && books.length > 0
            ? `共 ${books.length} 本书 · 点击封面继续阅读`
            : "把想读的书放进一个安静的地方"
        }
        actions={
          <>
            <Button variant="glass" size="sm" onClick={() => navigate("/search")}>
              <Search className="h-3.5 w-3.5" />
              搜索书籍
            </Button>
            {view === "grid" && (
              <div
                className="flex items-center gap-0.5 rounded-lg border border-[var(--ux-line)] bg-[color-mix(in_srgb,var(--ux-surface-2)_70%,transparent)] p-0.5"
                role="group"
                aria-label="书架列数"
              >
                {COLUMN_OPTIONS.map((option) => {
                  const active = columns === option.value;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      title={option.title}
                      aria-pressed={active}
                      onClick={() => changeColumns(option.value)}
                      className={cn(
                        "h-7 min-w-[26px] rounded-md px-1.5 text-[11px] font-semibold transition-colors",
                        active
                          ? "bg-[var(--ux-surface)] text-[var(--ux-ink)] shadow-sm"
                          : "text-[var(--ux-ink-3)] hover:text-[var(--ux-ink)]",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}
            <IconButton label={view === "grid" ? "切换为列表视图" : "切换为网格视图"} onClick={toggleView} className="h-8 w-8 rounded-lg">
              {view === "grid" ? <List className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />}
            </IconButton>
          </>
        }
      />

      {!booksLoaded ? (
        <div className={cn("grid gap-x-3 gap-y-6 sm:gap-x-4 md:gap-y-8", GRID_CLASS[String(columns)])}>
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="space-y-2.5">
              <Skeleton className={cn("aspect-[3/4] w-full", dense ? "rounded-xl" : "rounded-2xl")} />
              <Skeleton className="h-3.5 w-4/5 rounded-md" />
            </div>
          ))}
        </div>
      ) : books.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="h-7 w-7" />}
          title="书架还是空的"
          description={
            hasSources
              ? "去搜索一本书，进入详情页后加入书架；也可以先导入更多 Legado 书源。"
              : "还没有书源。导入 Legado 书源并完成转换后，就可以搜索并添加书籍了。"
          }
          action={
            <>
              <Button onClick={() => navigate("/search")}>
                <Search className="h-4 w-4" />
                搜索书籍
              </Button>
              <Button
                variant="glass"
                onClick={() => {
                  void refreshSources();
                  setImportOpen(true);
                }}
              >
                <Upload className="h-4 w-4" />
                导入 Legado 书源
              </Button>
            </>
          }
        />
      ) : view === "grid" ? (
        <motion.div
          layout
          className={cn("grid gap-x-3 gap-y-6 sm:gap-x-4 md:gap-y-8", GRID_CLASS[String(columns)])}
        >
          <AnimatePresence initial={false}>
            {books.map((book, index) => (
              <BookGridCard
                key={book.id}
                book={book}
                index={index}
                dense={dense}
                onOpen={() => navigate(`/book/${book.id}`)}
              />
            ))}
          </AnimatePresence>
        </motion.div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {books.map((book) => (
            <BookListRow key={book.id} book={book} onOpen={() => navigate(`/book/${book.id}`)} />
          ))}
        </div>
      )}

      {/* 移动端悬浮搜索按钮 */}
      {books.length > 0 && (
        <button
          type="button"
          onClick={() => navigate("/search")}
          aria-label="搜索书籍"
          className="fixed bottom-24 right-5 z-30 grid h-12 w-12 place-items-center rounded-2xl grad-bg text-[var(--ux-on-accent)] shadow-[0_14px_36px_-10px_var(--ux-accent)] transition-transform active:scale-95 md:hidden"
        >
          <Plus className="h-5 w-5" />
        </button>
      )}

      <ImportSourceDialog open={importOpen} onOpenChange={setImportOpen} />
    </div>
  );
}

function UnreadBadge({
  unread,
  compact,
  className,
}: {
  unread: number;
  compact?: boolean;
  className?: string;
}) {
  const text = unreadBadgeText(unread);
  if (!text) return null;
  return (
    <span
      className={cn(
        "absolute z-10 inline-flex items-center justify-center rounded-full grad-bg font-bold leading-none text-[var(--ux-on-accent)] shadow-[0_6px_16px_-4px_var(--ux-accent)] ring-2 ring-[var(--ux-page)]",
        compact
          ? "-right-1 -top-1 h-[20px] min-w-[20px] px-1 text-[10px]"
          : "-right-1.5 -top-1.5 h-[26px] min-w-[26px] px-1.5 text-[11px]",
        className,
      )}
      title={`未读 ${unread} 章`}
    >
      {text}
    </span>
  );
}

function BookGridCard({
  book,
  index,
  dense,
  onOpen,
}: {
  book: Book;
  index: number;
  dense?: boolean;
  onOpen: () => void;
}) {
  return (
    <motion.button
      type="button"
      layout
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: 0.32, delay: Math.min(index * 0.03, 0.24), ease: [0.2, 0.8, 0.2, 1] }}
      whileHover={{ y: -5 }}
      whileTap={{ scale: 0.985 }}
      onClick={onOpen}
      className="group relative flex flex-col text-left focus-visible:outline-none"
    >
      <div className="relative">
        <div
          className={cn(
            "overflow-hidden border border-[var(--ux-line)] shadow-[0_18px_42px_-24px_rgba(0,0,0,0.85)] transition-shadow duration-300 group-hover:shadow-[0_24px_54px_-22px_rgba(0,0,0,0.9)]",
            dense ? "rounded-xl" : "rounded-2xl",
          )}
        >
          <BookCover
            cover={book.cover}
            name={book.name}
            className="aspect-[3/4] w-full transition-transform duration-500 group-hover:scale-[1.03]"
          />
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-white/5 opacity-80 transition-opacity duration-300 group-hover:opacity-95" />
        </div>
        <UnreadBadge unread={book.unread} compact={dense} />
      </div>
      <p
        className={cn(
          "line-clamp-2 min-h-[2.4em] px-0.5 font-medium leading-snug tracking-tight text-[var(--ux-ink)] transition-colors group-hover:text-[var(--ux-accent)]",
          dense ? "mt-1.5 text-[11px]" : "mt-2.5 text-[13px] md:text-sm",
        )}
      >
        {book.name || "未命名"}
      </p>
    </motion.button>
  );
}

function BookListRow({ book, onOpen }: { book: Book; onOpen: () => void }) {
  const text = unreadBadgeText(book.unread);
  return (
    <motion.button
      type="button"
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      whileTap={{ scale: 0.995 }}
      onClick={onOpen}
      className="glass group flex w-full items-center gap-3.5 rounded-2xl p-3 text-left transition-colors hover:border-[var(--ux-line-2)] hover:bg-[var(--ux-surface-2)] focus-visible:outline-none"
    >
      <BookCover
        cover={book.cover}
        name={book.name}
        showTitleInFallback={false}
        className="h-[68px] w-[50px] shrink-0 rounded-xl border border-[var(--ux-line)]"
      />
      <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-snug text-[var(--ux-ink)] group-hover:text-[var(--ux-accent)]">
        {book.name || "未命名"}
      </span>
      {text ? (
        <span className="shrink-0 rounded-full bg-[var(--ux-accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--ux-accent)]">
          {text} 章未读
        </span>
      ) : (
        <span className="shrink-0 text-[11px] text-[var(--ux-ink-3)]">已读完</span>
      )}
    </motion.button>
  );
}