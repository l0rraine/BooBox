import { useEffect, useState } from "react";
import { BookOpen } from "lucide-react";
import { cn } from "@/lib/utils";

const palettes = [
  "linear-gradient(150deg, #3B2E6E, #1B1B2F)",
  "linear-gradient(150deg, #1E4A5F, #111B28)",
  "linear-gradient(150deg, #5A2E3F, #1D1420)",
  "linear-gradient(150deg, #2C4B36, #101A14)",
  "linear-gradient(150deg, #594626, #1C1710)",
];

function paletteFor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return palettes[hash % palettes.length];
}

export function BookCover({
  cover,
  name,
  className,
  imgClassName,
  showTitleInFallback = true,
}: {
  cover?: string | null;
  name: string;
  className?: string;
  imgClassName?: string;
  showTitleInFallback?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setFailed(false);
    setLoaded(false);
  }, [cover]);

  const hasCover = Boolean(cover && cover.trim()) && !failed;

  return (
    <div
      className={cn(
        "book-cover-fallback relative overflow-hidden bg-[var(--ux-surface-3)]",
        className,
      )}
      style={failed || !cover ? { background: paletteFor(name || "书") } : undefined}
    >
      {hasCover && (
        <img
          src={cover ?? ""}
          alt={name}
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={cn(
            "h-full w-full object-cover transition-opacity duration-500",
            loaded ? "opacity-100" : "opacity-0",
            imgClassName,
          )}
        />
      )}
      {!hasCover && (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center text-white/85">
          <BookOpen className="h-5 w-5 opacity-60" />
          {showTitleInFallback && (
            <span className="line-clamp-3 text-xs font-medium leading-snug tracking-wide">
              {name || "未命名"}
            </span>
          )}
          <span className="absolute inset-x-0 top-0 h-1/2 bg-gradient-to-b from-white/12 to-transparent" />
          <span className="absolute bottom-2 left-2 right-2 h-px bg-white/25" />
        </div>
      )}
    </div>
  );
}