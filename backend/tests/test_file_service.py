import pandas as pd

from app.services.file_service import FileService


def test_get_sheet_names_releases_excel_file_for_deletion(tmp_path):
    filepath = tmp_path / "payroll.xlsx"
    pd.DataFrame({"employee_id": [1]}).to_excel(filepath, index=False)

    assert FileService.get_sheet_names_from_path(filepath, ".xlsx") == ["Sheet1"]

    filepath.unlink()
    assert not filepath.exists()


def test_read_file_drops_columns_with_blank_excel_headers(tmp_path):
    filepath = tmp_path / "payroll.xlsx"
    pd.DataFrame(
        [[1, 100, 200]],
        columns=["Employee ID", "", None],
    ).to_excel(filepath, index=False)

    dataframe, _ = FileService.read_file(filepath, filepath.name)

    assert dataframe.columns.tolist() == ["Employee ID"]


def test_drop_unnamed_columns_preserves_explicitly_named_columns():
    dataframe = pd.DataFrame(
        columns=["Employee ID", "Unnamed: 41", "Unnamed: 41.1", "Unnamed Employee"],
    )

    cleaned = FileService._drop_unnamed_columns(dataframe)

    assert cleaned.columns.tolist() == ["Employee ID", "Unnamed Employee"]

def test_loading_a_file_without_the_catalog_does_not_overwrite_it(tmp_path, monkeypatch):
    """A script or test that reads one upload must not replace the catalog (and lose names)."""
    import json
    import pandas as pd
    import app.services.file_service as module
    from app.services.file_service import FileService

    pd.DataFrame({"Staff ID": ["E1"], "Basic": [100]}).to_csv(tmp_path / "abc.csv", index=False)
    catalog = {"abc": {"id": "abc", "filename": "Real Name.csv", "filepath": str(tmp_path / "abc.csv"),
                       "file_type": ".csv", "uploaded_at": "2026-01-01T00:00:00"}}
    (tmp_path / "file_catalog.json").write_text(json.dumps(catalog), encoding="utf-8")
    monkeypatch.setattr(module, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(FileService, "_catalog_path", tmp_path / "file_catalog.json")
    monkeypatch.setattr(FileService, "_catalog_loaded", False)
    monkeypatch.setattr(FileService, "_files", {})
    monkeypatch.setattr(FileService, "_dataframes", {})

    assert FileService.get_dataframe("abc") is not None
    assert FileService.get_file_info("abc")["filename"] == "Real Name.csv"
    assert json.loads((tmp_path / "file_catalog.json").read_text(encoding="utf-8")) == catalog
