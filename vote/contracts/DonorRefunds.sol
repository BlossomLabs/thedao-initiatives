// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BitMaps} from "@openzeppelin/contracts/utils/structs/BitMaps.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

interface ISanctionsOracle {
    function isSanctioned(address account) external view returns (bool);
}

/// @notice Refunds donors of initiatives the vote did not fund. One Merkle tree per
///         (Safe, token); the money stays in the initiative's Safe, which
///         approves this contract, and a claim pulls it from there.
/// @dev    Leaf: keccak256(bytes.concat(keccak256(abi.encode(index, account, amount)))),
///         as OpenZeppelin's StandardMerkleTree with ["uint256", "address", "uint256"].
///         A tree's used flags (a bitmap by leaf index, 256 to a storage word, any
///         number of leaves) survive root changes: an index keeps its meaning across
///         roots, so a used leaf is never paid again.
contract DonorRefunds is AccessControl, Pausable {
    using SafeERC20 for IERC20;
    using BitMaps for BitMaps.BitMap;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// RedStone Sanctions Oracle on Ethereum mainnet.
    ISanctionsOracle public constant SANCTIONS_ORACLE = ISanctionsOracle(0x574Ad490fE8087B580DB227a8Ca7EfB7C19Dc8C4);

    address public immutable sweepRecipient;
    uint64 public deadline;

    struct Tree {
        address safe;
        address token;
        bool swept; // Packed with token.
        bytes32 root;
        BitMaps.BitMap claimed;
    }

    struct Claim {
        uint256 id;
        uint256 index;
        uint256 amount;
        bytes32[] proof;
    }

    Tree[] private _trees;
    // keccak256(abi.encode(safe, token)) => tree id + 1; zero means unregistered.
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

    /// @param admin   Adds trees, sets roots, uses claims for donors, and grants or
    ///                revokes roles (DEFAULT_ADMIN_ROLE).
    /// @param pausers Each may pause and unpause payments.
    /// @param recipient The permanent destination for swept allowances.
    /// @param initialDeadline First Unix second at which sweeps are allowed.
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

    function treeCount() external view returns (uint256) {
        return _trees.length;
    }

    function trees(uint256 id) external view returns (address safe, address token, bytes32 root) {
        Tree storage tree = _trees[id];
        return (tree.safe, tree.token, tree.root);
    }

    function swept(address safe, address token) external view returns (bool) {
        uint256 idPlusOne = _treeIdPlusOne[keccak256(abi.encode(safe, token))];
        return idPlusOne != 0 && _trees[idPlusOne - 1].swept;
    }

    function isClaimed(uint256 id, uint256 index) external view returns (bool) {
        if (id >= _trees.length) revert UnknownTree();
        return _trees[id].claimed.get(index);
    }

    /// @notice Flags of leaves 256·word … 256·word + 255: bit i is leaf 256·word + i.
    function claimedWord(uint256 id, uint256 word) external view returns (uint256) {
        if (id >= _trees.length) revert UnknownTree();
        return _trees[id].claimed._data[word];
    }

    modifier whileOpen() {
        if (block.timestamp >= deadline) revert ClaimsClosed();
        _;
    }

    /// @notice The deadline can be extended even after some Safe/token pairs were swept.
    function setDeadline(uint64 newDeadline) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newDeadline == 0) revert ZeroDeadline();
        uint64 oldDeadline = deadline;
        deadline = newDeadline;
        emit DeadlineChanged(oldDeadline, newDeadline);
    }

    modifier afterDeadline() {
        if (block.timestamp < deadline) revert ClaimsStillOpen();
        _;
    }

    /// @notice Sweep the remaining allowance for one registered Safe/token pair.
    function sweep(uint256 id) external onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused afterDeadline {
        _sweep(id);
    }

    /// @notice Sweep multiple trees atomically. Each id must be distinct and have a remaining allowance.
    function sweepMany(uint256[] calldata ids) external onlyRole(DEFAULT_ADMIN_ROLE) whenNotPaused afterDeadline {
        for (uint256 i; i < ids.length; ++i) {
            _sweep(ids[i]);
        }
    }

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

    /// @param label The initiative's slug; kept in the event only.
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

    /// @notice Replaces a tree's root at once. Leaves already used stay used.
    function setRoot(uint256 id, bytes32 root) external onlyRole(DEFAULT_ADMIN_ROLE) whileOpen {
        Tree storage tree = _unsweptTree(id);
        tree.root = root;
        emit RootSet(id, root);
    }

    /// @notice Pays the caller's leaf from the tree's Safe.
    function claim(uint256 id, uint256 index, uint256 amount, bytes32[] calldata proof)
        external
        whenNotPaused
        whileOpen
    {
        _checkRecipient(msg.sender);
        _use(id, index, msg.sender, amount, proof, msg.sender, false);
    }

    /// @notice Pays several of the caller's leaves; if one fails, none is paid.
    function claimMany(Claim[] calldata claims) external whenNotPaused whileOpen {
        _checkRecipient(msg.sender);
        for (uint256 i; i < claims.length; ++i) {
            Claim calldata c = claims[i];
            _use(c.id, c.index, msg.sender, c.amount, c.proof, msg.sender, false);
        }
    }

    /// @notice Uses `account`'s leaf without them: pays `to`, or with `to == address(0)`
    ///         returns the claim to the tree's Safe (the money stays and the Safe's
    ///         approval drops by `amount`). Reverts, like any payment, if the Safe
    ///         does not hold `amount`.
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

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function _checkRecipient(address recipient) private view {
        if (SANCTIONS_ORACLE.isSanctioned(recipient)) revert SanctionedRecipient(recipient);
    }

    function _unsweptTree(uint256 id) private view returns (Tree storage tree) {
        if (id >= _trees.length) revert UnknownTree();
        tree = _trees[id];
        if (tree.swept) revert PairSwept();
    }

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
}
