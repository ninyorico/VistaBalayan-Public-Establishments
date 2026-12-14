-- Keep verified public rating compatibility fields synchronized with the
-- reviewer_user_id used by the current public RPC. The public summary view
-- still filters on these legacy fields for backward compatibility.

begin;

create or replace function public.sync_verified_rating_compatibility_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.reviewer_user_id is not null then
    new.user_id := new.reviewer_user_id;
    new.is_verified_account := true;
    new.suspicious_flag := false;
    new.deleted_at := null;
    new.moderation_status := 'published';
  end if;
  return new;
end;
$$;

drop trigger if exists sync_verified_rating_compatibility_fields on public.establishment_ratings;
create trigger sync_verified_rating_compatibility_fields
before insert or update of reviewer_user_id on public.establishment_ratings
for each row
execute function public.sync_verified_rating_compatibility_fields();

-- Repair only rows already written by the verified public RPC. No rating,
-- comment, establishment, or ownership value is changed.
update public.establishment_ratings
   set user_id = reviewer_user_id,
       is_verified_account = true,
       suspicious_flag = false,
       deleted_at = null,
       moderation_status = 'published'
 where reviewer_user_id is not null
   and (
     user_id is distinct from reviewer_user_id
     or is_verified_account is distinct from true
     or suspicious_flag is distinct from false
     or deleted_at is not null
     or moderation_status is distinct from 'published'
   );

commit;
