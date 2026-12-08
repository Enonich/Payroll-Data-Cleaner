"""
File handling service - manages file uploads, storage, and retrieval
"""
import os
import uuid
import json
import shutil
from pathlib import Path
from datetime import datetime
from typing import Dict, List, Optional, Tuple
import pandas as pd
import numpy as np
from app.config import UPLOAD_DIR, EXPORT_DIR, ALLOWED_EXTENSIONS, CSV_ENCODINGS


class FileService:
    """Service for handling file operations"""
    
    # In-memory store for file metadata and dataframes
    _files: Dict[str, Dict] = {}
    _dataframes: Dict[str, pd.DataFrame] = {}
    _catalog_path = UPLOAD_DIR / "file_catalog.json"
    # Two payroll files plus an allowance/deduction breakdown file.
    _retained_upload_count = 3
    # Only a process that has read the catalog may write it. Otherwise a script or test that
    # touches one file would replace the catalog with just that file, losing original names.
    _catalog_loaded = False

    # One sheet of a workbook can be used as a file of its own through a sheet source ID,
    # "<file id>::<sheet number>" (Excel forbids ":" in sheet names). The workbook's own
    # selected sheet is not involved, so a saved audit always reads the sheet it was run on,
    # and two sheets of one workbook can be compared with each other.
    SHEET_SEPARATOR = "::"
    _sheet_meta: Dict[str, Dict] = {}

    @classmethod
    def sheet_source_id(cls, file_id: str, sheet_name: str) -> str:
        """Return the source ID for one sheet of an uploaded workbook."""
        metadata = cls._files.get(file_id)
        if not metadata:
            raise ValueError("File not found")
        sheet_names = cls.get_sheet_names(file_id) or []
        if sheet_name not in sheet_names:
            raise ValueError(f"Sheet '{sheet_name}' not found")
        return f"{file_id}{cls.SHEET_SEPARATOR}{sheet_names.index(sheet_name)}"

    @classmethod
    def _split_sheet_id(cls, file_id: str) -> Tuple[str, Optional[int]]:
        parent_id, separator, index = str(file_id).partition(cls.SHEET_SEPARATOR)
        if not separator or not index.isdigit():
            return file_id, None
        return parent_id, int(index)

    @classmethod
    def _sheet_source(cls, file_id: str) -> Optional[Tuple[str, Dict, str]]:
        """(parent id, parent metadata, sheet name) for a sheet source ID, else None."""
        parent_id, index = cls._split_sheet_id(file_id)
        if index is None:
            return None
        parent = cls._files.get(parent_id)
        if parent is None:
            cls.get_dataframe(parent_id)  # restore the workbook's metadata from disk
            parent = cls._files.get(parent_id)
        if parent is None:
            return None
        sheet_names = cls.get_sheet_names(parent_id) or []
        if index >= len(sheet_names):
            return None
        return parent_id, parent, sheet_names[index]

    @classmethod
    def _load_sheet_source(cls, file_id: str) -> Optional[pd.DataFrame]:
        source = cls._sheet_source(file_id)
        if source is None:
            return None
        parent_id, parent, sheet_name = source
        filepath = Path(parent.get('filepath') or '')
        try:
            df, encoding = cls.read_file(filepath, parent.get('filename', filepath.name), sheet_name=sheet_name)
        except Exception:
            return None
        cls._dataframes[file_id] = df
        cls._sheet_meta[file_id] = cls._sheet_metadata(file_id, parent_id, parent, sheet_name, df, encoding)
        return df

    @staticmethod
    def _sheet_metadata(file_id, parent_id, parent, sheet_name, df, encoding) -> Dict:
        metadata = {
            key: value for key, value in parent.items()
            if key not in ('sheet_names', 'selected_sheet')
        }
        metadata.update({
            'id': file_id,
            'parent_id': parent_id,
            'filename': f"{parent.get('filename', 'Workbook')} ({sheet_name})",
            'workbook_filename': parent.get('filename'),
            'sheet_name': sheet_name,
            'encoding': encoding,
            'columns': df.columns.tolist(),
            'row_count': len(df),
        })
        return metadata

    @classmethod
    def _forget_sheet_sources(cls, parent_id: str, sheet_name: Optional[str] = None) -> None:
        """Drop cached sheet sources of a workbook (only those for sheet_name, if given)."""
        prefix = f"{parent_id}{cls.SHEET_SEPARATOR}"
        for source_id in [key for key in list(cls._sheet_meta) + list(cls._dataframes) if str(key).startswith(prefix)]:
            if sheet_name is None or cls._sheet_meta.get(source_id, {}).get('sheet_name') in (None, sheet_name):
                cls._sheet_meta.pop(source_id, None)
                cls._dataframes.pop(source_id, None)

    @classmethod
    def _read_catalog(cls) -> Dict[str, Dict]:
        if not cls._catalog_path.exists():
            return {}
        try:
            with open(cls._catalog_path, encoding='utf-8') as catalog_file:
                return json.load(catalog_file)
        except (OSError, json.JSONDecodeError):
            return {}

    @classmethod
    def _persist_catalog(cls) -> None:
        if not cls._catalog_loaded:
            return
        catalog = {
            file_id: metadata
            for file_id, metadata in cls._files.items()
            if not metadata.get('is_generated', False)
        }
        temporary_path = cls._catalog_path.with_suffix('.tmp')
        with open(temporary_path, 'w', encoding='utf-8') as catalog_file:
            json.dump(catalog, catalog_file, indent=2)
        temporary_path.replace(cls._catalog_path)

    @classmethod
    def load_persisted_files(cls) -> None:
        """Restore uploaded-file metadata after a server restart."""
        catalog = cls._read_catalog()
        cls._catalog_loaded = True

        for file_id, metadata in catalog.items():
            filepath = Path(metadata.get('filepath', ''))
            if filepath.exists() and filepath.suffix.lower() in ALLOWED_EXTENSIONS:
                cls._files[file_id] = metadata

        # Files uploaded before the catalog existed have no original filename metadata.
        for filepath in UPLOAD_DIR.iterdir():
            if filepath.suffix.lower() not in ALLOWED_EXTENSIONS:
                continue
            file_id = filepath.stem
            if file_id not in cls._files:
                cls._files[file_id] = {
                    'id': file_id,
                    'filename': filepath.name,
                    'filepath': str(filepath),
                    'file_type': filepath.suffix.lower(),
                    'encoding': None,
                    'size': filepath.stat().st_size,
                    'columns': [],
                    'row_count': 0,
                    'uploaded_at': datetime.fromtimestamp(filepath.stat().st_mtime).isoformat(),
                }

        retained_files = sorted(
            cls._files.items(),
            key=lambda item: item[1].get('uploaded_at', ''),
            reverse=True,
        )[:cls._retained_upload_count]
        retained_ids = {file_id for file_id, _ in retained_files}
        for file_id, metadata in list(cls._files.items()):
            if file_id in retained_ids:
                continue
            filepath = Path(metadata['filepath'])
            if filepath.exists():
                filepath.unlink()
            del cls._files[file_id]

        cls._persist_catalog()

    @staticmethod
    def _json_safe_scalar(value):
        if value is None:
            return None
        try:
            if pd.isna(value):
                return None
        except (TypeError, ValueError):
            pass
        if isinstance(value, np.generic):
            return value.item()
        if isinstance(value, pd.Timestamp):
            return value.isoformat()
        if hasattr(value, 'isoformat'):
            try:
                return value.isoformat()
            except (TypeError, ValueError):
                pass
        return value

    @classmethod
    def _json_safe_dataframe(cls, df: pd.DataFrame) -> pd.DataFrame:
        if df is None or len(df) == 0:
            return df
        if hasattr(df, 'map'):
            safe_df = df.map(cls._json_safe_scalar)
        else:
            safe_df = df.applymap(cls._json_safe_scalar)
        return safe_df.astype(object).where(pd.notna(safe_df), None)

    @staticmethod
    def _drop_unnamed_columns(df: pd.DataFrame) -> pd.DataFrame:
        named_columns = ~df.columns.astype(str).str.match(r'^Unnamed:\s*\d+(?:\.\d+)?$', case=False)
        return df.loc[:, named_columns]
    
    @classmethod
    def read_file(cls, filepath: Path, filename: str, sheet_name=0) -> Tuple[pd.DataFrame, str]:
        """
        Read a file (CSV or Excel) and return a DataFrame
        Tries multiple encodings for CSV files
        """
        ext = Path(filename).suffix.lower()
        
        if ext == '.csv':
            # Try multiple encodings
            for encoding in CSV_ENCODINGS:
                try:
                    df = pd.read_csv(filepath, encoding=encoding)
                    return cls._drop_unnamed_columns(df), encoding
                except (UnicodeDecodeError, pd.errors.ParserError):
                    continue
            raise ValueError(f"Could not read CSV file with any of the supported encodings")
        
        elif ext == '.xlsx':
            df = pd.read_excel(filepath, engine='openpyxl', sheet_name=sheet_name)
            return cls._drop_unnamed_columns(df), 'xlsx'
        
        elif ext == '.xls':
            # Some .xls files are actually HTML exports (e.g. from web apps).
            # Try HTML parsing first, then fall back to genuine xlrd binary.
            try:
                dfs = pd.read_html(str(filepath))
                if dfs:
                    return cls._drop_unnamed_columns(dfs[0]), 'html'
            except Exception:
                pass
            # Genuine Excel 97-2003 binary format – requires xlrd 2.x
            df = pd.read_excel(filepath, engine='xlrd', sheet_name=sheet_name)
            return cls._drop_unnamed_columns(df), 'xls'
        
        else:
            raise ValueError(f"Unsupported file extension: {ext}")
    
    @classmethod
    def save_uploaded_file(cls, file_content: bytes, filename: str) -> str:
        """
        Save an uploaded file and return its ID
        """
        ext = Path(filename).suffix.lower()
        if ext not in ALLOWED_EXTENSIONS:
            raise ValueError(f"File type {ext} not allowed. Allowed: {ALLOWED_EXTENSIONS}")
        
        # Generate unique ID
        file_id = str(uuid.uuid4())
        
        # Save file to disk
        filepath = UPLOAD_DIR / f"{file_id}{ext}"
        with open(filepath, 'wb') as f:
            f.write(file_content)
        
        # Read the file into a DataFrame
        df, encoding = cls.read_file(filepath, filename, sheet_name=0)
        sheet_names = cls.get_sheet_names_from_path(filepath, ext)
        
        # Store metadata
        cls._files[file_id] = {
            'id': file_id,
            'filename': filename,
            'filepath': str(filepath),
            'file_type': ext,
            'encoding': encoding,
            'size': len(file_content),
            'columns': df.columns.tolist(),
            'row_count': len(df),
            'uploaded_at': datetime.now().isoformat()
        }
        if sheet_names:
            cls._files[file_id]['sheet_names'] = sheet_names
            cls._files[file_id]['selected_sheet'] = sheet_names[0]
        
        # Store DataFrame
        cls._dataframes[file_id] = df
        cls._persist_catalog()
        
        return file_id
    
    @classmethod
    def get_file_info(cls, file_id: str) -> Optional[Dict]:
        """Get file metadata by ID (an uploaded file or one sheet of a workbook)."""
        metadata = cls._files.get(file_id)
        if metadata is not None or cls._split_sheet_id(file_id)[1] is None:
            return metadata
        if file_id not in cls._sheet_meta:
            cls._load_sheet_source(file_id)
        return cls._sheet_meta.get(file_id)
    
    @classmethod
    def get_dataframe(cls, file_id: str) -> Optional[pd.DataFrame]:
        """Get DataFrame by file ID, falling back to disk if not in memory."""
        df = cls._dataframes.get(file_id)
        if df is not None:
            return df
        if cls._split_sheet_id(file_id)[1] is not None:
            return cls._load_sheet_source(file_id)
        return cls._try_load_from_disk(file_id)

    @classmethod
    def _try_load_from_disk(cls, file_id: str) -> Optional[pd.DataFrame]:
        """Reload a file from the uploads directory by file_id.
        Called automatically when a file is not found in memory
        (e.g. after a server restart with --reload).
        Returns the original unprocessed DataFrame or None.
        """
        for ext in ('.csv', '.xlsx', '.xls'):
            filepath = UPLOAD_DIR / f"{file_id}{ext}"
            if not filepath.exists():
                continue
            try:
                # Prefer what the catalog knows (the original filename) over a placeholder.
                metadata = cls._files.get(file_id) or cls._read_catalog().get(file_id) or {
                    'id': file_id,
                    'filename': filepath.name,
                    'filepath': str(filepath),
                    'file_type': ext,
                    'size': filepath.stat().st_size,
                    'uploaded_at': datetime.now().isoformat(),
                }
                selected_sheet = metadata.get('selected_sheet', 0)
                df, encoding = cls.read_file(filepath, filepath.name, sheet_name=selected_sheet)
                metadata.update({
                    'filepath': str(filepath),
                    'file_type': ext,
                    'encoding': encoding,
                    'size': filepath.stat().st_size,
                    'columns': df.columns.tolist(),
                    'row_count': len(df),
                })
                sheet_names = cls.get_sheet_names_from_path(filepath, ext)
                if sheet_names:
                    metadata['sheet_names'] = sheet_names
                    metadata['selected_sheet'] = selected_sheet if selected_sheet in sheet_names else sheet_names[0]
                    if metadata['selected_sheet'] != selected_sheet:
                        df, encoding = cls.read_file(filepath, filepath.name, sheet_name=metadata['selected_sheet'])
                        metadata.update({
                            'encoding': encoding,
                            'columns': df.columns.tolist(),
                            'row_count': len(df),
                        })
                cls._files[file_id] = metadata
                cls._dataframes[file_id] = df
                cls._persist_catalog()
                return df
            except Exception:
                pass

        generated_path = EXPORT_DIR / f"{file_id}.csv"
        if generated_path.exists():
            try:
                df = pd.read_csv(generated_path)
                cls._files[file_id] = {
                    'id': file_id,
                    'filename': generated_path.name,
                    'filepath': str(generated_path),
                    'file_type': 'generated',
                    'is_generated': True,
                    'encoding': 'utf-8',
                    'size': generated_path.stat().st_size,
                    'columns': df.columns.tolist(),
                    'row_count': len(df),
                    'uploaded_at': datetime.fromtimestamp(generated_path.stat().st_mtime).isoformat(),
                }
                cls._dataframes[file_id] = df
                return df
            except (OSError, pd.errors.ParserError, UnicodeDecodeError):
                pass
        return None
    
    @classmethod
    def update_dataframe(cls, file_id: str, df: pd.DataFrame) -> bool:
        """Update a stored DataFrame and its persisted uploaded file."""
        if file_id not in cls._files:
            return cls._update_sheet_source(file_id, df)
        filepath = Path(cls._files[file_id].get('filepath') or '')
        if filepath.exists():
            temporary_path = filepath.with_name(f"{filepath.stem}.tmp{filepath.suffix}")
            if filepath.suffix.lower() == '.csv':
                df.to_csv(temporary_path, index=False)
            elif filepath.suffix.lower() == '.xlsx' and cls._files[file_id].get('selected_sheet'):
                shutil.copy2(filepath, temporary_path)
                with pd.ExcelWriter(temporary_path, engine='openpyxl', mode='a', if_sheet_exists='replace') as writer:
                    df.to_excel(writer, index=False, sheet_name=cls._files[file_id]['selected_sheet'])
            elif filepath.suffix.lower() in ('.xlsx', '.xls'):
                df.to_excel(temporary_path, index=False, engine='openpyxl')
            else:
                raise ValueError(f"Unsupported file extension: {filepath.suffix}")
            temporary_path.replace(filepath)
        cls._dataframes[file_id] = df
        cls._forget_sheet_sources(file_id, cls._files[file_id].get('selected_sheet'))
        cls._files[file_id]['columns'] = df.columns.tolist()
        cls._files[file_id]['row_count'] = len(df)
        if filepath.exists():
            cls._files[file_id]['size'] = filepath.stat().st_size
        cls._persist_catalog()
        return True

    @classmethod
    def _update_sheet_source(cls, file_id: str, df: pd.DataFrame) -> bool:
        """Write one sheet back into its workbook, leaving the other sheets as they were."""
        source = cls._sheet_source(file_id)
        if source is None:
            return False
        parent_id, parent, sheet_name = source
        filepath = Path(parent.get('filepath') or '')
        if filepath.suffix.lower() != '.xlsx':
            raise ValueError("Only .xlsx workbooks can be changed one sheet at a time")
        if filepath.exists():
            temporary_path = filepath.with_name(f"{filepath.stem}.tmp{filepath.suffix}")
            shutil.copy2(filepath, temporary_path)
            with pd.ExcelWriter(temporary_path, engine='openpyxl', mode='a', if_sheet_exists='replace') as writer:
                df.to_excel(writer, index=False, sheet_name=sheet_name)
            temporary_path.replace(filepath)
            parent['size'] = filepath.stat().st_size
        cls._forget_sheet_sources(parent_id, sheet_name)
        cls._dataframes[file_id] = df
        cls._sheet_meta[file_id] = cls._sheet_metadata(file_id, parent_id, parent, sheet_name, df, 'xlsx')
        if parent.get('selected_sheet') == sheet_name:
            cls._dataframes[parent_id] = df
            parent['columns'] = df.columns.tolist()
            parent['row_count'] = len(df)
        cls._persist_catalog()
        return True

    @staticmethod
    def get_sheet_names_from_path(filepath: Path, extension: str) -> List[str]:
        if extension not in ('.xlsx', '.xls'):
            return []
        try:
            with pd.ExcelFile(filepath) as excel_file:
                return excel_file.sheet_names
        except Exception:
            return []

    @classmethod
    def get_sheet_names(cls, file_id: str) -> Optional[List[str]]:
        metadata = cls.get_file_info(file_id)
        if not metadata:
            return None
        sheet_names = metadata.get('sheet_names')
        if sheet_names:
            return sheet_names
        filepath = Path(metadata.get('filepath') or '')
        sheet_names = cls.get_sheet_names_from_path(filepath, metadata.get('file_type', ''))
        if sheet_names:
            metadata['sheet_names'] = sheet_names
            metadata['selected_sheet'] = metadata.get('selected_sheet', sheet_names[0])
            cls._persist_catalog()
        return sheet_names

    @classmethod
    def select_sheet(cls, file_id: str, sheet_name: str) -> bool:
        metadata = cls.get_file_info(file_id)
        if not metadata:
            return False
        sheet_names = cls.get_sheet_names(file_id) or []
        if sheet_name not in sheet_names:
            raise ValueError(f"Sheet '{sheet_name}' not found")
        filepath = Path(metadata.get('filepath') or '')
        df, encoding = cls.read_file(filepath, metadata.get('filename', filepath.name), sheet_name=sheet_name)
        cls._dataframes[file_id] = df
        metadata.update({
            'selected_sheet': sheet_name,
            'encoding': encoding,
            'columns': df.columns.tolist(),
            'row_count': len(df),
        })
        cls._persist_catalog()
        return True
    
    @classmethod
    def get_preview(cls, file_id: str, rows: int = 100) -> Optional[Dict]:
        """Get a preview of the file data"""
        df = cls.get_dataframe(file_id)
        if df is None:
            return None
        
        preview_df = cls._json_safe_dataframe(df.head(rows))
        return {
            'columns': df.columns.tolist(),
            'data': preview_df.to_dict(orient='records'),
            'total_rows': len(df),
            'preview_rows': len(preview_df)
        }

    @classmethod
    def get_data(cls, file_id: str, offset: int = 0, limit: Optional[int] = None) -> Optional[Dict]:
        """Get file data with optional slicing. If limit is None, returns all rows from offset."""
        df = cls.get_dataframe(file_id)
        if df is None:
            return None

        safe_offset = max(0, int(offset or 0))
        if limit is None:
            data_df = df.iloc[safe_offset:]
        else:
            safe_limit = max(0, int(limit))
            data_df = df.iloc[safe_offset:safe_offset + safe_limit]

        data_df = cls._json_safe_dataframe(data_df)

        return {
            'columns': df.columns.tolist(),
            'data': data_df.to_dict(orient='records'),
            'total_rows': len(df),
            'returned_rows': len(data_df),
            'offset': safe_offset,
            'limit': limit,
        }
    
    @classmethod
    def list_files(cls) -> List[Dict]:
        """List all uploaded files"""
        return list(cls._files.values())
    
    @classmethod
    def delete_file(cls, file_id: str) -> bool:
        """Delete a file by ID"""
        if file_id not in cls._files:
            return False
        
        # Delete from disk
        filepath = Path(cls._files[file_id]['filepath'])
        if filepath.exists():
            filepath.unlink()
        
        # Remove from memory
        del cls._files[file_id]
        if file_id in cls._dataframes:
            del cls._dataframes[file_id]
        cls._forget_sheet_sources(file_id)
        cls._persist_catalog()
        
        return True
    
    @classmethod
    def export_dataframe(cls, file_id: str, format: str = 'csv', 
                         filename: Optional[str] = None) -> Optional[Path]:
        """Export a DataFrame to a file"""
        df = cls.get_dataframe(file_id)
        if df is None:
            return None
        
        info = cls.get_file_info(file_id)
        if filename is None:
            base_name = Path(info['filename']).stem
            filename = f"{base_name}_processed"
        
        if format == 'csv':
            export_path = EXPORT_DIR / f"{filename}.csv"
            df.to_csv(export_path, index=False)
        elif format == 'xlsx':
            export_path = EXPORT_DIR / f"{filename}.xlsx"
            df.to_excel(export_path, index=False, engine='openpyxl')
        else:
            raise ValueError(f"Unsupported export format: {format}")
        
        return export_path
    
    @classmethod
    def create_new_file(cls, df: pd.DataFrame, filename: str) -> str:
        """Create a new file entry from a DataFrame"""
        file_id = str(uuid.uuid4())
        filepath = EXPORT_DIR / f"{file_id}.csv"
        df.to_csv(filepath, index=False)
        
        cls._files[file_id] = {
            'id': file_id,
            'filename': filename,
            'filepath': str(filepath),
            'file_type': 'generated',
            'is_generated': True,
            'encoding': 'utf-8',
            'size': filepath.stat().st_size,
            'columns': df.columns.tolist(),
            'row_count': len(df),
            'uploaded_at': datetime.now().isoformat()
        }
        
        cls._dataframes[file_id] = df
        return file_id
