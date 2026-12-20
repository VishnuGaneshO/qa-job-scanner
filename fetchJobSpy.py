import argparse
import json
import sys
from datetime import date, datetime


SEARCH_TERMS = [
    "QA Automation Engineer",
    "SDET",
    "Quality Analyst",
    "Software Test Engineer",
]
SITES = ["indeed", "naukri"]


def clean_val(val):
    if val is None:
        return ""
    if isinstance(val, (datetime, date)):
        return val.isoformat()
    s = str(val).strip()
    if s.lower() in ("nan", "nat", "none", "<na>"):
        return ""
    return s


def main():
    parser = argparse.ArgumentParser(description="Fetch fresh 48h QA openings via python-jobspy")
    parser.add_argument("--location", default="Chennai, Tamil Nadu", help="Target location string")
    parser.add_argument("--hours", type=int, default=48, help="Max age of postings in hours")
    args = parser.parse_args()

    try:
        from jobspy import scrape_jobs
    except ImportError as exc:
        print(f"[JobSpy] python-jobspy not installed ({exc}). Skipping Phase 2.", file=sys.stderr)
        print("[]")
        return 0

    collected = []
    seen_urls = set()
    seen_titles = set()

    for site in SITES:
        for term in SEARCH_TERMS:
            try:
                df = scrape_jobs(
                    site_name=[site],
                    search_term=term,
                    location=args.location,
                    results_wanted=20,
                    hours_old=args.hours,
                    country_indeed="India",
                )
            except Exception as exc:
                print(
                    f"[JobSpy] Warning on site={site}, term='{term}': {exc}",
                    file=sys.stderr,
                )
                continue

            if df is None or getattr(df, "empty", True):
                continue

            for _, row in df.iterrows():
                title = clean_val(row.get("title"))
                company = clean_val(row.get("company"))
                job_url = clean_val(row.get("job_url"))
                job_url_direct = clean_val(row.get("job_url_direct"))
                primary_url = (job_url_direct or job_url).split("#")[0].rstrip("/").lower()

                title_key = f"{''.join(ch for ch in company.lower() if ch.isalnum())}:::{''.join(ch for ch in title.lower() if ch.isalnum())}"
                if not title or (primary_url and primary_url in seen_urls) or (title_key in seen_titles):
                    continue

                if primary_url:
                    seen_urls.add(primary_url)
                seen_titles.add(title_key)

                raw_emails = row.get("emails")
                emails_str = ""
                if isinstance(raw_emails, (list, tuple)):
                    emails_str = ", ".join(clean_val(e) for e in raw_emails if clean_val(e))
                else:
                    emails_str = clean_val(raw_emails)

                collected.append(
                    {
                        "site": clean_val(row.get("site")) or site,
                        "title": title,
                        "company": company or "Unknown Company",
                        "location": clean_val(row.get("location")) or args.location,
                        "job_url": job_url,
                        "job_url_direct": job_url_direct,
                        "company_url": clean_val(row.get("company_url")),
                        "date_posted": clean_val(row.get("date_posted")),
                        "description": clean_val(row.get("description")),
                        "emails": emails_str,
                    }
                )

    print(
        f"[JobSpy] Collected {len(collected)} unique listing(s) across {len(SITES)} sites (hours_old={args.hours}).",
        file=sys.stderr,
    )
    print(json.dumps(collected, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
