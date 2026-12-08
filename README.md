# Payroll Data Cleaning Application

A full-stack web application for cleaning, processing, and comparing payroll data. Built with FastAPI (Python) backend and React frontend.

## Features

### Data Cleaning
- **Staff ID Normalization**: Remove `.0` suffix, standardize formats
- **Currency Value Cleaning**: Handle commas, dashes, and various number formats
- **Grade/Rank Normalization**: Handle Roman numerals, spacing, and common variations
- **Branch Name Corrections**: Fix common typos

### Comparisons
- **Salary Comparison**: Compare basic salaries, take-home pay between files
- **Employee Presence**: Find employees in one file but not another
- **ID Matching**: Normalize IDs for matching (handles 166xxxx vs 116xxxx formats)

### Template Generation
- **Allowance Files**: Generate individual allowance files from payroll data
- **Deduction Files**: Generate individual deduction files from payroll data
- **Employee Import**: Generate employee import templates

### Step Matching
- **Salary Scale Matching**: Match employees to salary scale steps based on grade and salary

## Project Structure

```
payroll_app/
├── backend/
│   ├── app/
│   │   ├── __init__.py
│   │   ├── main.py              # FastAPI application
│   │   ├── config.py            # Configuration
│   │   ├── models/
│   │   │   └── schemas.py       # Pydantic models
│   │   ├── routers/
│   │   │   ├── upload.py        # File upload endpoints
│   │   │   ├── cleaning.py      # Data cleaning endpoints
│   │   │   ├── comparison.py    # Comparison endpoints
│   │   │   └── export.py        # Export endpoints
│   │   └── services/
│   │       ├── file_service.py       # File handling
│   │       ├── cleaning_service.py   # Data cleaning functions
│   │       ├── comparison_service.py # Comparison functions
│   │       ├── template_service.py   # Template generation
│   │       └── step_matching_service.py # Step matching
│   └── requirements.txt
│
└── frontend/
    ├── src/
    │   ├── components/
    │   │   ├── Layout.jsx
    │   │   ├── FileUploader.jsx
    │   │   ├── DataTable.jsx
    │   │   └── FileCard.jsx
    │   ├── pages/
    │   │   ├── Dashboard.jsx
    │   │   ├── Upload.jsx
    │   │   ├── Cleaning.jsx
    │   │   ├── Comparison.jsx
    │   │   └── Export.jsx
    │   ├── services/
    │   │   └── api.js
    │   ├── App.jsx
    │   ├── main.jsx
    │   └── index.css
    ├── package.json
    └── vite.config.js
```

## Quick Start

### Backend Setup

```bash
cd payroll_app/backend

# Create virtual environment
python -m venv venv

# Activate virtual environment
# Windows:
venv\Scripts\activate
# Linux/Mac:
source venv/bin/activate

# Install dependencies
pip install -r requirements.txt

# Run the server
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

The API will be available at http://localhost:8000
- API Documentation: http://localhost:8000/docs
- Alternative docs: http://localhost:8000/redoc

### Frontend Setup

```bash
cd payroll_app/frontend

# Install dependencies
npm install

# Run development server
npm run dev
```

The frontend will be available at http://localhost:3000

## API Endpoints

### Upload
- `POST /api/upload/` - Upload a single file
- `POST /api/upload/multiple` - Upload multiple files
- `GET /api/upload/` - List all files
- `GET /api/upload/{file_id}` - Get file info
- `GET /api/upload/{file_id}/preview` - Preview file data
- `DELETE /api/upload/{file_id}` - Delete a file

### Cleaning
- `POST /api/cleaning/clean` - Apply comprehensive cleaning
- `POST /api/cleaning/normalize-ids` - Normalize staff IDs
- `POST /api/cleaning/clean-currency` - Clean currency columns
- `POST /api/cleaning/normalize-grades` - Normalize grades
- `POST /api/cleaning/match-steps` - Match employees to salary steps

### Comparison
- `POST /api/comparison/salary` - Compare salaries
- `POST /api/comparison/employees` - Compare employee presence
- `POST /api/comparison/generate-allowances` - Generate allowance/deduction files

### Export
- `GET /api/export/{file_id}/csv` - Download as CSV
- `GET /api/export/{file_id}/excel` - Download as Excel
- `GET /api/export/{file_id}/stats` - Get file statistics

## Supported File Formats

- CSV (with automatic encoding detection: UTF-8, Latin-1, CP1252)
- Excel (.xlsx)
- Legacy Excel (.xls)

## Technologies Used

### Backend
- **FastAPI**: Modern Python web framework
- **Pandas**: Data manipulation and analysis
- **NumPy**: Numerical computing
- **OpenPyXL**: Excel file handling
- **Uvicorn**: ASGI server

### Frontend
- **React 18**: UI framework
- **Vite**: Build tool
- **TailwindCSS**: Styling
- **React Router**: Navigation
- **TanStack Table**: Data tables
- **React Dropzone**: File uploads
- **Axios**: HTTP client
- **Lucide React**: Icons

## Development

### Running Tests
```bash
# Backend tests
cd backend
pytest

# Frontend tests
cd frontend
npm test
```

### Building for Production
```bash
# Frontend build
cd frontend
npm run build
```

When `frontend/dist` exists, the backend serves the built app itself, so
`uvicorn app.main:app` on its own gives you the whole application on one port.

## Deploying to Render

The repository includes a `Dockerfile` and a `render.yaml` Blueprint. The image
builds the React app and runs the FastAPI backend, which serves both the API and
the frontend from a single web service.

1. Push the repository to GitHub (or GitLab).
2. In the Render dashboard choose **New > Blueprint** and select the repository.
3. Enter a value for `APP_PASSWORD` when Render asks. It becomes the sign-in
   password (username `admin` unless you change `APP_USERNAME`).
4. Deploy. Render checks `/health` to know the service is up.

The Blueprint uses Render's **free** plan, which has no persistent disk.
Uploads, exports, audit history and edited column definitions are wiped
whenever the service restarts, redeploys, or spins down after about 15 minutes
without traffic. The first visit after a spin-down takes up to a minute while
the service wakes up.

To keep data, switch to a paid plan, add a disk in `render.yaml` and set
`DATA_DIR` to its mount path (for example `/var/data`).

Keep the service on a single instance and a single worker. Uploaded files are
cached in memory per process, and SQLite on a disk does not support several
instances.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATA_DIR` | `backend/` | Folder for uploads, exports, the database and edited column definitions |
| `APP_PASSWORD` | empty (no sign-in) | When set, every page and API call except `/health` asks for a username and password |
| `APP_USERNAME` | `admin` | Username for the sign-in above |
| `CORS_ORIGINS` | `http://localhost:3000,http://localhost:5173` | Comma-separated origins allowed to call the API from another domain |
| `FRONTEND_DIST` | `frontend/dist` | Built frontend to serve; ignored if the folder does not exist |
| `SSF_EMPLOYEE_RATE`, `PF_EMPLOYEE_RATE`, `PAYE_BANDS_JSON`, ... | Ghana 2024 rates | Statutory rates; see `backend/app/config.py` |

To try the production image locally:

```bash
docker build -t payroll-data-cleaner .
docker run -p 8000:8000 -e DATA_DIR=/var/data -v payroll-data:/var/data -e APP_PASSWORD=change-me payroll-data-cleaner
```

## License

MIT License
