// 导出 (M9-1) and its 重试 (M9-4): one request, which answers the project
// exporting, or exported at once with the film there is (a work exported
// and not changed since, the sample). The lock, the download and what is
// told are app/cut/export.ts's useExport.
import { exportFilm } from "../api/client";

export const startExport = (workId: string) => exportFilm(workId);
