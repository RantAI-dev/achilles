// The wire types of a Drive file's version history, under the names their users import.
import type { components } from '../schema.gen';

type Schemas = components['schemas'];

export type AssetResponse = Schemas['AssetResponse'];
export type CreateBlobResponse = Schemas['CreateBlobResponse'];
export type FileDownloadResponse = Schemas['FileDownloadResponse'];
export type FileVersionAuthor = Schemas['FileVersionAuthorResponse'];
export type FileVersion = Schemas['FileVersionResponse'];
export type FileVersionResult = Schemas['FileVersionResultResponse'];
export type FileVersionPage = Schemas['FileVersionListResponse'];
export type FileVersionPin = Schemas['FileVersionPinResponse'];
export type FileVersionUploadRequest = Schemas['VersionUploadRequest'];
