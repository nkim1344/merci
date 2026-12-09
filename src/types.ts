export type SpreadMode = 'auto' | 'single' | 'spread';
export type StageBackdrop = 'warm' | 'dark';

export interface CatalogMeta {
  id: string;
  title: string;
  venue: string;
  category: string;
  description: string;
  originalFilename: string;
  fileSize: number;
  spreadMode: SpreadMode;
  updatedAt: string;
}

export interface CatalogListResponse {
  activeCatalogId: string;
  publicBaseUrl?: string;
  catalogs: CatalogMeta[];
}

export interface AdminStatus {
  configuredViaEnv: boolean;
  claimed: boolean;
  authenticated: boolean;
  username?: string;
}

export interface PdfPageInfo {
  pageNumber: number;
  width: number;
  height: number;
  aspectRatio: number;
}
