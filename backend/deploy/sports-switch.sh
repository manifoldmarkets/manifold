# Sourced by the Windows API and scheduler deploy scripts.
read_sports_switch() (
    set -o pipefail
    local service=$1
    shift
    gcloud compute "$@" | node "$(dirname "${BASH_SOURCE[0]}")/../scripts/read-sports-switch.cjs" "$service"
)

validate_prod_sports_switch() {
    case $NEXT_PUBLIC_SPORTS_BDL_ENABLED in
        true|false) ;;
        *) echo "NEXT_PUBLIC_SPORTS_BDL_ENABLED must be true or false on prod." >&2; return 1 ;;
    esac
}
