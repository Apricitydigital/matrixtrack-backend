# Employee Master and Self Attendance

Employee Master requests `GET /api/employees?include_self_attendance=true`. It includes active Self Attendance accounts that have no matching regular employee identity at their assigned site. The directory adds no database records and changes no attendance history. Legacy clients without this flag retain the numeric employee response.

Self Attendance rows use `self:<UUID>` directory IDs, an explicit `record_source`, and their current City/Zone/Site. City and site scopes apply independently to each source. A shared employee code alone does not hide or combine two people. Matching requires the code and site plus matching phone, or matching name when neither account has a phone. Existing regular assignments retain their original actions.

The web search, filters, totals, pagination and exports include these directory rows. They are excluded from numeric regular-attendance metadata calls. Their profile/document actions open their existing Self Attendance registration under its existing access permissions; they never invoke regular-employee edit/delete/media endpoints. Missing registrations do not generate profile links. Private selfie/document storage references and encrypted Aadhaar are not exposed by this directory projection.

Every row includes `uan`: from the employee record for regular employees, and from the registration request for Self Attendance accounts. It is null when none was given.

Deploy backend and frontend for the opt-in directory behavior. No migration or mobile release is required.
