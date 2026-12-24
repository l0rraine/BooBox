import { api } from "@/lib/api";
import type { MergeReport } from "@/lib/types";
import { toast } from "@/store/toast";

/**
 * 同步完成后的提示。
 *
 * 增、改一律静默——那是同步本该做的事。
 * 只有「跟随云端删掉了东西」才说一声：用户不主动看就不知道书没了，
 * 这是告知，不是征求同意。
 */
function notify(report: MergeReport) {
  const details = [
    ...report.booksDeletedNames.map((name) => ({ label: `已删除书籍：${name}` })),
    ...report.sourcesDeletedNames.map((name) => ({ label: `已删除书源：${name}` })),
    ...report.orphanedBooks.map((line) => ({ label: `失去书源：${line}` })),
    ...report.booksSkipped.map((line) => ({ label: `未同步：${line}` })),
  ];
  if (!details.length) return;
  const parts: string[] = [];
  if (report.booksDeleted) parts.push(`${report.booksDeleted} 本书`);
  if (report.sourcesDeleted) parts.push(`${report.sourcesDeleted} 个书源`);
  const title = parts.length
    ? `云端已同步，跟随云端删除了 ${parts.join("、")}`
    : "云端同步时有书未能导入";
  toast.info(title, "展开查看具体条目", { details });
}

/**
 * 与云端同步一次。**不询问用户**：云端增就增、删就删、进度变了就覆盖。
 *
 * @returns 本次是否改动了本地库（调用方据此刷新界面）
 */
export async function syncWithCloud(force = false): Promise<boolean> {
  const result = await api.cloudSync(force);
  if (result.report) notify(result.report);
  return result.changed;
}
