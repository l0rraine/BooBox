import { useEffect, useRef, useState } from "react";
import { BookOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import { ensureCover, peekCover } from "@/lib/coverCache";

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

/** 已经成功显示过的封面：重新挂载时直接不透明显示，避免再次淡入或“空白” */
const loadedCovers = new Set<string>();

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
  const remote = (cover ?? "").trim();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [src, setSrc] = useState<string>(() => peekCover(remote) ?? remote);
  const [loaded, setLoaded] = useState<boolean>(() => Boolean(remote) && loadedCovers.has(remote));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!remote) {
      setSrc("");
      setLoaded(false);
      setFailed(false);
      return;
    }
    // 已有本地缓存（data URL）就直接用，避免再走一次网络
    setSrc(peekCover(remote) ?? remote);
    setLoaded(loadedCovers.has(remote));
    setFailed(false);

    let alive = true;
    void ensureCover(remote).then((local) => {
      if (!alive || !local) return;
      setSrc((current) => (current === local ? current : local));
    });
    return () => {
      alive = false;
    };
  }, [remote]);

  // 关键修复：图片命中缓存时浏览器不会再派发 load 事件，
  // 只靠 onLoad 会让 opacity 永远停在 0（返回书架后封面“消失”就是这个原因）。
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !src) return;
    if (img.complete && img.naturalWidth > 0) {
      loadedCovers.add(remote);
      setLoaded(true);
    }
  }, [src, remote]);

  const handleLoad = () => {
    if (remote) loadedCovers.add(remote);
    setLoaded(true);
  };

  const handleError = () => {
    // 本地缓存图损坏时先回退到远端地址，远端也失败才显示占位
    if (remote && src !== remote) {
      setSrc(remote);
      return;
    }
    setFailed(true);
    setLoaded(false);
  };

  const hasCover = Boolean(src) && !failed;

  return (
    <div
      className={cn(
        "book-cover-fallback relative overflow-hidden bg-[var(--ux-surface-3)]",
        className,
      )}
      // 封面还没就绪时也铺渐变底，避免出现一块空白
      style={!hasCover || !loaded ? { background: paletteFor(name || "书") } : undefined}
    >
      {hasCover && (
        <img
          ref={imgRef}
          src={src}
          alt={name}
          loading="lazy"
          decoding="async"
          onLoad={handleLoad}
          onError={handleError}
          className={cn(
            "h-full w-full object-cover transition-opacity duration-300",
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