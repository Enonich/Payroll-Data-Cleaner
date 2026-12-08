import pandas as pd
import pytest

import app.services.file_service as module
from app.services.file_service import FileService


@pytest.fixture
def workbook(monkeypatch, tmp_path):
    """An uploaded two-sheet workbook, in an isolated FileService."""
    monkeypatch.setattr(module, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(FileService, "_catalog_path", tmp_path / "file_catalog.json")
    monkeypatch.setattr(FileService, "_catalog_loaded", True)
    monkeypatch.setattr(FileService, "_files", {})
    monkeypatch.setattr(FileService, "_dataframes", {})
    monkeypatch.setattr(FileService, "_sheet_meta", {})

    path = tmp_path / "upload.xlsx"
    with pd.ExcelWriter(path, engine="openpyxl") as writer:
        pd.DataFrame({"Staff ID": ["E1", "E2"], "Basic": [100, 200]}).to_excel(writer, sheet_name="June", index=False)
        pd.DataFrame({"Staff ID": ["E1", "E2", "E3"], "Basic": [110, 200, 300]}).to_excel(writer, sheet_name="July", index=False)
    file_id = FileService.save_uploaded_file(path.read_bytes(), "Payroll.xlsx")
    return file_id


def test_each_sheet_is_its_own_source(workbook):
    june = FileService.sheet_source_id(workbook, "June")
    july = FileService.sheet_source_id(workbook, "July")
    assert june == f"{workbook}::0" and july == f"{workbook}::1"

    assert FileService.get_dataframe(june)["Basic"].tolist() == [100, 200]
    assert FileService.get_dataframe(july)["Basic"].tolist() == [110, 200, 300]
    info = FileService.get_file_info(july)
    assert info["filename"] == "Payroll.xlsx (July)"
    assert info["row_count"] == 3 and info["sheet_name"] == "July" and info["parent_id"] == workbook
    # Sheet sources never appear in the upload list or change the workbook's own sheet.
    assert [f["id"] for f in FileService.list_files()] == [workbook]
    assert FileService.get_file_info(workbook)["selected_sheet"] == "June"


def test_sheet_source_survives_a_change_of_selected_sheet(workbook):
    july = FileService.sheet_source_id(workbook, "July")
    FileService.select_sheet(workbook, "July")
    FileService.select_sheet(workbook, "June")
    FileService._dataframes.clear()
    FileService._sheet_meta.clear()
    assert FileService.get_dataframe(july)["Staff ID"].tolist() == ["E1", "E2", "E3"]


def test_updating_one_sheet_keeps_the_others(workbook):
    june = FileService.sheet_source_id(workbook, "June")
    july = FileService.sheet_source_id(workbook, "July")
    df = FileService.get_dataframe(july)
    assert FileService.update_dataframe(july, df[df["Staff ID"] != "E3"])

    FileService._dataframes.clear()
    FileService._sheet_meta.clear()
    assert FileService.get_dataframe(july)["Staff ID"].tolist() == ["E1", "E2"]
    assert FileService.get_dataframe(june)["Basic"].tolist() == [100, 200]
    assert FileService.get_sheet_names(workbook) == ["June", "July"]


def test_unknown_sheets_are_rejected(workbook):
    with pytest.raises(ValueError):
        FileService.sheet_source_id(workbook, "August")
    assert FileService.get_file_info(f"{workbook}::9") is None
    assert FileService.get_dataframe(f"{workbook}::9") is None


def test_deleting_the_workbook_drops_its_sheets(workbook):
    july = FileService.sheet_source_id(workbook, "July")
    FileService.get_dataframe(july)
    FileService.delete_file(workbook)
    assert FileService.get_file_info(july) is None
