-- Role depends on the session. Evaluate it once per statement, including for counts.
ALTER POLICY loanrequests_all_staff ON public."loanRequests"
    USING ((SELECT public.get_my_role()) IN ('staff', 'admin'));

ALTER POLICY reservations_all_staff ON public.reservations
    USING ((SELECT public.get_my_role()) IN ('staff', 'admin'));
