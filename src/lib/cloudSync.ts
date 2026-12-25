import { api } from "@/lib/api";
import type { MergeReport } from "@/lib/types";
import { toast } from "@/store/toast";

/**
 * 同步完成后的提示。**不询问、不可取消**，只是告知。
 *
 * 两种情况值得说一声：
 * - 云端存档较新，本地跟着更新了（新增 / 更新）——不然用户只会看到书架悄悄变了；
 * - 跟随云端删掉了东西——用户不主动看就不知道书没了。
 *
 * 什么变化都没有时一个字都不说。
 */
export function notify(report: MergeReport) {
  const details = [
    ...report.booksDeletedNames.map((name) => ({ label: `已删除书籍：${name}` })),
    ...report.sourcesDeletedNames.map((name) => ({ label: `已删除书源：${name}` })),
    ...report.orphanedBooks.map((line) => ({ label: `失去书源：${line}` })),
    ...report.booksSkipped.map((line) => ({ label: `未同步：${line}` })),
  ];

  const added = report.booksAdded + report.sourcesAdded;
  const updated = report.booksUpdated + report.sourcesUpdated;
  const deleted = report.booksDeleted + report.sourcesDeleted;
  const touched = added + updated + deleted;
  if (!touched && !details.length) return;

  // 删除优先说：它是唯一会让用户「东西不见了」的变化。
  // 只有跳过条目、没有任何增改删时，不能说「云端较新」——那会误导。
  const parts: string[] = [];
  if (report.booksDeleted) parts.push(`${report.booksDeleted} 本书`);
  if (report.sourcesDeleted) parts.push(`${report.sourcesDeleted} 个书源`);
  const changes: string[] = [];
  if (added) changes.push(`新增 ${added} 项`);
  if (updated) changes.push(`更新 ${updated} 项`);

  const title = parts.length
    ? `云端已同步，跟随云端删除了 ${parts.join("、")}`
    : added || updated
      ? "云端存档较新，已自动更新"
      : "云端同步时有书未能导入";
  const description = changes.length
    ? `${changes.join("、")}${details.length ? "；展开查看具体条目" : ""}`
    : details.length
      ? "展开查看具体条目"
      : undefined;
  toast.info(title, description, details.length ? { details } : undefined);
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
