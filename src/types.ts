export type SpreadMode = 'auto' | 'single' | 'spread';
export type StageBackdrop = 'warm' | 'dark';
export type CatalogSourceType = 'slides-public' | 'builtin' | 'upload';

export interface CatalogMeta {
  id: string;
  title: string;
  venue: string;
  category: string;
  description: string;
  sourceType: CatalogSourceType;
  googleSlidesUrl?: string;
  presentationId?: string;
  originalFilename: string;
  fileSize: number;
  spreadMode: SpreadMode;
  updatedAt: string;
}

export interface CatalogListResponse {
  activeCatalogId: string;
  persistenceMode?: 'postgres' | 'disk' | 'local';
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
