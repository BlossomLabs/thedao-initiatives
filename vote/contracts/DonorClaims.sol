// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BitMaps} from "@openzeppelin/contracts/utils/structs/BitMaps.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/**
 * @notice The one method used of the sanctions oracle.
 */
interface ISanctionsOracle {
    /**
     * @notice Whether an address is on the sanctions list.
     * @param account The address to look up.
     * @return True if it is listed.
     */
    function isSanctioned(address account) external view returns (bool);
}

/**
 * @title DonorClaims
 * @notice Donors of initiatives the vote did not fund claim their donations back.
 *         One Merkle tree per (Safe, token); the money stays in the initiative's Safe,
 *         which approves this contract, and a claim pulls it from there.
 * @dev Leaf: keccak256(bytes.concat(keccak256(abi.encode(index, account, amount)))),
 *      as OpenZeppelin's StandardMerkleTree with ["uint256", "address", "uint256"].
 *      A tree's used flags (a bitmap by leaf index, 256 to a storage word, any
 *      number of leaves) survive root changes: an index keeps its meaning across
 *      roots, so a used leaf is never paid again.
 */
contract DonorClaims is AccessControl, Pausable {
    using SafeERC20 for IERC20;
    using BitMaps for BitMaps.BitMap;

    /**
     * @notice May pause and unpause payments.
     */
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /**
     * @notice RedStone Sanctions Oracle on Ethereum mainnet.
     */
    ISanctionsOracle public constant SANCTIONS_ORACLE = ISanctionsOracle(0x574Ad490fE8087B580DB227a8Ca7EfB7C19Dc8C4);

    /**
     * @notice Where every sweep sends the money. Fixed at deployment.
     */
    address public immutable sweepRecipient;

    /**
     * @notice First Unix second at which claims are closed and sweeps allowed.
     */
    uint64 public deadline;

    /**
     * @dev One Safe and token's claims. `claimed` flags used leaves by index.
     */
    struct Tree {
        address safe;
        address token;
        bool swept; // Packed with token.
        bytes32 root;
        BitMaps.BitMap claimed;
    }

    /**
     * @dev One leaf for `claimMany`: the tree's `id`, then the arguments of `claim`.
     */
    struct Claim {
        uint256 id;
        uint256 index;
        uint256 amount;
        bytes32[] proof;
    }

    /**
     * @dev Every tree, by id.
     */
    Tree[] private _trees;

    /**
     * @dev keccak256(abi.encode(safe, token)) => tree id + 1; zero means unregistered.
     */
    mapping(bytes32 => uint256) private _treeIdPlusOne;

    event TreeAdded(uint256 indexed id, address indexed safe, address indexed token, bytes32 root, string label);
    event RootSet(uint256 indexed id, bytes32 root);
    event Claimed(uint256 indexed id, uint256 index, address indexed account, address to, uint256 amount, bool byAdmin);
    event DeadlineChanged(uint64 oldDeadline, uint64 newDeadline);
    event Swept(address indexed safe, address indexed token, uint256 amount);

    error ClaimsClosed();
    error ClaimsStillOpen();
    error PairSwept();
    error TreeAlreadyExists();
    error ZeroDeadline();
    error NothingToSweep();
    error UnknownTree();
    error AlreadyClaimed();
    error InvalidProof();
    error SanctionedRecipient(address recipient);
    error ZeroAddress();

    /**
     * @dev Only before the deadline.
     */
    modifier whileOpen() {
        if (block.timestamp >= deadline) revert ClaimsClosed();
        _;
    }

    /**
     * @dev Only from the deadline on.
     */
    modifier afterDeadline() {
        if (block.timestamp < deadline) revert ClaimsStillOpen();
        _;
    }

    /**
     * @notice Sets the roles, the sweep recipient and the deadline. The deployer gets no role.
     * @param admin Adds trees, sets roots, uses claims for donors, sets the deadline, sweeps,
     *        and grants or revokes roles (DEFAULT_ADMIN_ROLE).
     * @param pausers Each may pause and unpause payments (PAUSER_ROLE).
     * @param recipient The permanent destination for swept allowances.
     * @param initialDeadline First Unix second at which claims are closed and sweeps allowed.
     */
    constructor(address admin, address[] memory pausers, address recipient, uint64 initialDeadline) {
        if (admin == address(0) || recipient == address(0)) revert ZeroAddress();
        if (initialDeadline == 0) revert ZeroDeadline();
        sweepRecipient = recipient;
        deadline = initialDeadline;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        for (uint256 i; i < pausers.length; ++i) {
            if (pausers[i] == address(0)) revert ZeroAddress();
            _grantRole(PAUSER_ROLE, pausers[i]);
        }
    }

    // --- Donors ---

    /**
     * @notice Pays the caller's leaf from the tree's Safe.
     * @dev The caller must be the leaf's account and must not be sanctioned.
     * @param id The tree's id.
     * @param index The leaf's index in the tree.
     * @param amount The leaf's amount, in the token's smallest unit.
     * @param proof The leaf's Merkle proof against the tree's current root.
     */
    function claim(uint256 id, uint256 index, uint256 amount, bytes32[] calldata proof)
        external
        whenNotPaused
        whileOpen
    {
        _checkRecipient(msg.sender);
        _use(id, index, msg.sender, amount, proof, msg.sender, false);
    }

    /**
     * @notice Pays several of the caller's leaves; if one fails, none is paid.
     * @param claims The leaves to pay, from any trees.
     */
    function claimMany(Claim[] calldata claims) external whenNotPaused whileOpen {
        _checkRecipient(msg.sender);
        for (uint256 i; i < claims.length; ++i) {
            Claim calldata c = claims[i];
            _use(c.id, c.index, msg.sender, c.amount, c.proof, msg.sender, false);
        }
    }

    // --- Admin ---

    /**
     * @notice Registers the tree of one Safe and token. Each pair can have only one.
     * @dev The Safe approves this contract for the token separately.
     * @param safe The initiative's Safe, which holds the money.
     * @param token The ERC-20 the tree pays.
     * @param root The tree's Merkle root.
     * @param label The initiative's slug; kept in the event only.
     * @return id The new tree's id: ids count up from zero.
     */
    function addTree(address safe, address token, bytes32 root, string calldata label)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        whileOpen
        returns (uint256 id)
    {
        if (safe == address(0) || token == address(0)) revert ZeroAddress();
        bytes32 key = keccak256(abi.encode(safe, token));
        if (_treeIdPlusOne[key] != 0) revert TreeAlreadyExists();
        id = _trees.length;
        _treeIdPlusOne[key] = id + 1;
        Tree storage tree = _trees.push();
        tree.safe = safe;
        tree.token = token;
        tree.root = root;
        emit TreeAdded(id, safe, token, root, label);
    }

    /**
     * @notice Replaces a tree's root at once. Leaves already used stay used.
     * @dev Flags go by index, so a new root must keep every leaf's index.
     * @param id The tree's id.
     * @param root The new Merkle root.
     */
    function setRoot(uint256 id, bytes32 root) external onlyRole(DEFAULT_ADMIN_ROLE) whileOpen {
        Tree storage tree = _unsweptTree(id);
        tree.root = root;
        emit RootSet(id, root);
    }

    /**
     * @notice Uses `account`'s leaf without them: pays `to`, or with `to == address(0)`
     *         returns the claim to the tree's Safe (the money stays and the Safe's
     *         approval drops by `amount`). Reverts, like any payment, if the Safe
     *         does not hold `amount`.
     * @dev The sanctions check is on the address paid, not on `account`.
     * @param id The tree's id.
     * @param index The leaf's index in the tree.
     * @param account The leaf's account: the donor.
     * @param amount The leaf's amount, in the token's smallest unit.
     * @param proof The leaf's Merkle proof against the tree's current root.
     * @param to The address paid, or zero for the tree's Safe.
     */
    function adminClaim(
        uint256 id,
        uint256 index,
        address account,
        uint256 amount,
        bytes32[] calldata proof,
        address to
    ) external onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused whileOpen {
        if (to == address(0)) {
            if (id >= _trees.length) revert UnknownTree();
            to = _trees[id].safe;
        }
        _checkRecipient(to);
        _use(id, index, account, amount, proof, to, true);
    }

    /**
     * @notice Moves the deadline, to any time but zero. It can be extended even after some
     *         Safe/token pairs were swept; those pairs stay closed.
     * @param newDeadline First Unix second at which claims are closed and sweeps allowed.
     */
    function setDeadline(uint64 newDeadline) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newDeadline == 0) revert ZeroDeadline();
        uint64 oldDeadline = deadline;
        deadline = newDeadline;
        emit DeadlineChanged(oldDeadline, newDeadline);
    }

    /**
     * @notice Sends the remaining allowance of one tree's Safe/token pair to `sweepRecipient`,
     *         and closes the pair for good.
     * @dev Reverts if the allowance is zero or the Safe holds less than it.
     * @param id The tree's id.
     */
    function sweep(uint256 id) external onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused afterDeadline {
        _sweep(id);
    }

    /**
     * @notice Sweeps several trees; if one fails, none is swept.
     * @param ids The trees' ids. Each must be distinct and have a remaining allowance.
     */
    function sweepMany(uint256[] calldata ids) external onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused afterDeadline {
        for (uint256 i; i < ids.length; ++i) {
            _sweep(ids[i]);
        }
    }

    // --- Pausers ---

    /**
     * @notice Stops every payment: claims, admin claims and sweeps.
     */
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /**
     * @notice Lets payments run again.
     */
    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    // --- Views ---

    /**
     * @notice How many trees are registered.
     * @return The count; the last tree's id is one less.
     */
    function treeCount() external view returns (uint256) {
        return _trees.length;
    }

    /**
     * @notice One tree's Safe, token and current root. Reverts for an unknown id.
     * @param id The tree's id.
     * @return safe The Safe that pays.
     * @return token The ERC-20 paid.
     * @return root The current Merkle root.
     */
    function trees(uint256 id) external view returns (address safe, address token, bytes32 root) {
        Tree storage tree = _trees[id];
        return (tree.safe, tree.token, tree.root);
    }

    /**
     * @notice Whether a Safe/token pair was swept.
     * @param safe The initiative's Safe.
     * @param token The ERC-20.
     * @return True once swept; false for a pair with no tree.
     */
    function swept(address safe, address token) external view returns (bool) {
        uint256 idPlusOne = _treeIdPlusOne[keccak256(abi.encode(safe, token))];
        return idPlusOne != 0 && _trees[idPlusOne - 1].swept;
    }

    /**
     * @notice Whether a leaf was used, by its donor or by the admin.
     * @dev Does not check that the tree has such a leaf.
     * @param id The tree's id.
     * @param index The leaf's index in the tree.
     * @return True once used.
     */
    function isClaimed(uint256 id, uint256 index) external view returns (bool) {
        if (id >= _trees.length) revert UnknownTree();
        return _trees[id].claimed.get(index);
    }

    /**
     * @notice The used flags of 256 leaves at once.
     * @param id The tree's id.
     * @param word Which 256 leaves: 256·word … 256·word + 255.
     * @return The flags: bit i is leaf 256·word + i.
     */
    function claimedWord(uint256 id, uint256 word) external view returns (uint256) {
        if (id >= _trees.length) revert UnknownTree();
        return _trees[id].claimed._data[word];
    }

    // --- Private ---

    /**
     * @dev Checks a leaf, flags it used, then pays it from the tree's Safe. Callers check
     *      the roles, the pause, the deadline and the recipient.
     * @param id The tree's id.
     * @param index The leaf's index in the tree.
     * @param account The leaf's account: the donor.
     * @param amount The leaf's amount, in the token's smallest unit.
     * @param proof The leaf's Merkle proof against the tree's current root.
     * @param to The address paid.
     * @param byAdmin Whether the admin uses the leaf; kept in the event only.
     */
    function _use(
        uint256 id,
        uint256 index,
        address account,
        uint256 amount,
        bytes32[] calldata proof,
        address to,
        bool byAdmin
    ) private {
        Tree storage tree = _unsweptTree(id);
        BitMaps.BitMap storage claimed = tree.claimed;
        if (claimed.get(index)) revert AlreadyClaimed();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
        if (!MerkleProof.verifyCalldata(proof, tree.root, leaf)) revert InvalidProof();
        claimed.set(index);
        IERC20(tree.token).safeTransferFrom(tree.safe, to, amount);
        emit Claimed(id, index, account, to, amount, byAdmin);
    }

    /**
     * @dev Marks the tree swept, then moves the Safe's whole remaining allowance to
     *      `sweepRecipient`. Callers check the role, the pause and the deadline.
     * @param id The tree's id.
     */
    function _sweep(uint256 id) private {
        Tree storage tree = _unsweptTree(id);
        address safe = tree.safe;
        IERC20 token = IERC20(tree.token);
        uint256 amount = token.allowance(safe, address(this));
        if (amount == 0) revert NothingToSweep();
        tree.swept = true;
        token.safeTransferFrom(safe, sweepRecipient, amount);
        emit Swept(safe, address(token), amount);
    }

    /**
     * @dev Reverts if the tree is unknown or was swept.
     * @param id The tree's id.
     * @return tree The tree.
     */
    function _unsweptTree(uint256 id) private view returns (Tree storage tree) {
        if (id >= _trees.length) revert UnknownTree();
        tree = _trees[id];
        if (tree.swept) revert PairSwept();
    }

    /**
     * @dev Reverts if the sanctions oracle lists `recipient`.
     * @param recipient The address about to be paid.
     */
    function _checkRecipient(address recipient) private view {
        if (SANCTIONS_ORACLE.isSanctioned(recipient)) revert SanctionedRecipient(recipient);
    }
}
